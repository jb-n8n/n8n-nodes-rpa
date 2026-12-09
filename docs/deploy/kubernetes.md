# Runbook: the RPA browser service on Kubernetes

**For:** the platform operator whose n8n runs on Kubernetes. **What:** a runbook that installs the browser service next to n8n, with Amazon EKS as the worked example, and runs the first automation.

This runbook installs the RPA browser service next to an n8n that runs on Kubernetes, with Amazon EKS as the worked example. It covers the first day too: n8n's credential, the connection check and the first automation. For an n8n on Amazon ECS, use [aws-ecs.md](aws-ecs.md) instead.

The service is a Deployment of the `rpa-browser` image: Playwright's run-server behind the RPA token gate. Each pod serves a fixed number of browser sessions (4 by default), reports metrics on port 9464 when it has a metrics token, and drains on scale-in. n8n's workers connect to it through the **RPA Browser** credential in Browser Server mode. Chromium never runs inside an n8n pod.

What's in the repository:

| Path | What it is |
|---|---|
| [`deploy/helm/rpa-browser`](../../deploy/helm/rpa-browser) | The Helm chart. Its README covers drain, scaling and egress in detail. |
| [`deploy/terraform/modules/k8s-browser`](../../deploy/terraform/modules/k8s-browser) | A Terraform module that installs the chart with one `helm_release`. |
| [`deploy/terraform/examples/eks-attach`](../../deploy/terraform/examples/eks-attach) | Attach: the browser service next to an n8n you already run on EKS. |
| [`deploy/terraform/examples/eks-managed-terraform-aws-n8n`](../../deploy/terraform/examples/eks-managed-terraform-aws-n8n) | Managed: n8n on EKS with n8n's own Terraform module, plus a worker pool for RPA and the whole shape of RPA: the browser service scaled by KEDA, RPA Queue, RPA Control, audit delivery and scraping. |
| [`deploy/terraform/examples/aks-managed-terraform-azurerm-n8n`](../../deploy/terraform/examples/aks-managed-terraform-azurerm-n8n) | Managed on Azure: n8n on AKS with n8n's own Azure module, in a VNet you bring, with the same worker pool and the same whole shape of RPA. RPA Control sits behind an internal Azure load balancer. |
| [`deploy/test/kind-e2e.sh`](../../deploy/test/kind-e2e.sh) | The chart end to end on a throwaway kind cluster: the session limit and the drain on pod deletion. |

## 1. Before you start

- **n8n 2.45 or later ([Compatibility](../reference/compatibility.md)), in queue mode.** Set `EXECUTIONS_MODE=queue` on the main pods and every worker. n8n's Helm chart and n8n's Terraform module do this already.
- **The RPA node package on the main pods, every worker and every webhook processor.** The main pods need it to show the node and for the credential type that the public API checks; the workers need it to run.
  - **From npm:** install `n8n-nodes-rpa` once under **Settings → Community nodes**, and set `N8N_REINSTALL_MISSING_PACKAGES=true` (in n8n's module: `n8n_reinstall_missing_packages = true`) so every pod that starts later installs it too. It is an unverified community package (it depends on `playwright-core`), so n8n must allow installing unverified packages. Loading it needs `N8N_COMMUNITY_PACKAGES_ENABLED=true`.
  - **Or a custom image** with the package baked in, from [`docker/n8n.Dockerfile`](../../docker/n8n.Dockerfile) (build context: the repository root): push it to your registry and run it as n8n's image for the main pods, the workers and the webhook processors. It keeps the npm install out of pod start. The package is in the image's `~/.n8n/nodes`, so it loads in the workers and webhook processors that n8n's chart starts with `command: ["n8n"]`, past the image's entrypoint; where a volume is mounted on `~/.n8n`, the entrypoint copies it into the volume on every start. If your image's tag is not an n8n version, set the task runner sidecar's tag to the n8n version inside it (2.45.3; in n8n's module: `n8n_task_runner_image_tag`). To build it from the release tarball instead of the source, download and check `n8n-nodes-rpa-<version>.tgz` from the [GitHub Release](https://github.com/jb-n8n/n8n-nodes-rpa/releases) (`gh attestation verify n8n-nodes-rpa-<version>.tgz --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/publish.yml --source-ref refs/tags/v<version>`, and its SHA-256) and add `--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding only the tarball>` to `docker build`. A checkout of a commit that has no release needs no tarball: the default builds and packs the package inside the image build. `--build-arg N8N_IMAGE=n8nio/n8n:<version>` builds on another n8n than the one the Dockerfile pins by digest; the base is then pulled by tag. For nodes of another architecture than your machine (x86 nodes from an arm64 machine), build with `docker buildx build --platform linux/amd64 --push`: the published images are built for both `linux/amd64` and `linux/arm64`, and the n8n image's Dockerfile has no step that names an architecture.
  - The templates name the node by its package (`n8n-nodes-rpa.playwright`). If an imported template shows an unknown node, the package is missing on that pod, or the templates come from a different version: import them from the installed version (the package's `templates/` folder, or the repository at its `v<version>` tag).
- **Tools:** Terraform 1.11 or later (1.13 or later for the managed examples), `kubectl`, `helm` (3 or 4), `node` 22.12 or later (for `npx`) and `openssl` 3 (the trial CA on the install pages uses `-addext`: check `openssl version`). On EKS, the AWS CLI as well: the providers get cluster tokens from `aws eks get-token`. On AKS, the Azure CLI, for `az login` and `az aks get-credentials`. To build the custom n8n image or copy images, Docker with buildx. The steps run from a checkout of this repository at the
  version's tag (`git clone --branch v<version> https://github.com/jb-n8n/n8n-nodes-rpa`).
- **A CNI that enforces NetworkPolicy.** Without one, the browser's NetworkPolicy is accepted and silently ignored. On EKS, turn on the VPC CNI's network policy agent (see [Security notes](#9-security-notes)). On AKS, the cluster needs a network policy engine, chosen when the cluster is made. Calico and Cilium also enforce it.
- **For scaling on session use (KEDA):** KEDA, a Prometheus that scrapes port 9464 of the browser pods, and a metrics token for that scrape ([KEDA details](#10-drain-evictions-and-scaling)). Without them the chart scales on CPU (`hpa-cpu`), which needs metrics-server.

## 2. Choose attach or managed

| You have | Use |
|---|---|
| n8n already running on Kubernetes (any distribution; the example is EKS) | **Attach**: `eks-attach`, or the [`k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md) module in your own root module, or the chart alone with `helm install`. |
| No n8n yet, and you want it on EKS | **Managed**: `eks-managed-terraform-aws-n8n`. It deploys n8n with n8n's module, an `rpa` worker pool, and the browser service in a namespace of its own. |
| No n8n yet, and you want it on AKS | **Managed**: `aks-managed-terraform-azurerm-n8n`. The same shape with n8n's Azure module, in a VNet you bring, with Cilium as the network policy engine. |
| n8n on Amazon ECS | [aws-ecs.md](aws-ecs.md). The ECS setup is attach only; n8n publishes no ECS module. |

The managed examples use worker pools, an early-alpha n8n feature that needs an Enterprise license with `feat:workerPools`, and a preview build of n8n's chart. Read the README of the one you choose first.

## 3. The image

The image is `ghcr.io/jb-n8n/rpa-browser:<version>`, built from `images/browser/`. Its Playwright version must match the node's `playwright-core` (1.63 today; docs/reference/operator.md, "Version matching"). A mismatch fails every run with `browser_unavailable` and names the version it needs.

**Publishing it (owner, once).** `.github/workflows/browser-image.yml` publishes only from a `browser-v<major>.<minor>.<patch>` tag on `main`, or from `main` by hand, after the image's tests pass. Before the first publish:

1. Create the GitHub environment `ghcr` (**Settings → Environments**). Add required reviewers, and a deployment branch and tag policy that allows only `main` and `browser-v*`. Without it, GitHub creates the environment on the first run with no approval gate.
2. Push a tag, for example `git tag browser-v0.4.0 && git push origin browser-v0.4.0`, and approve the run.
3. Make the package public (**Packages → rpa-browser → Package settings → Change visibility**), or give your cluster a pull secret (`imagePullSecrets`). The same tag publishes `rpa-queue` and `rpa-control`, and GitHub may make a package private the first time it is pushed: check those two and change them the same way.
4. Check the provenance: `gh attestation verify oci://ghcr.io/jb-n8n/rpa-browser:<version> --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/browser-image.yml --source-ref refs/tags/browser-v<version>`. With `--signer-workflow` and `--source-ref`, `gh` accepts only an attestation that this repository's image workflow made for that version's tag.

To keep image pulls inside your network, copy the image into your own registry, for example with `docker buildx imagetools create --tag <registry>/rpa-browser:<version> ghcr.io/jb-n8n/rpa-browser:<version>`, and pin it by digest (`image.digest`).

## 4. Create the token secret

n8n's credential and the gate share one token, 32 characters or more. The chart and the module never create it and never take it as a value, so it stays out of Helm values and Terraform state.

**With the script.** From the repository root, `deploy/scripts/rpa-secrets.sh` makes the Secret `rpa-browser-token` with the token under `token`: 32 random bytes from `openssl rand`, as 64 hex characters, which go through a pipe into `kubectl create`. The token is in no file, no command line and no shell history, and the script never shows it. It makes the Secret only when it is missing and never replaces one that is there, so you can run it again:

```sh
kubectl create namespace rpa-browser
deploy/scripts/rpa-secrets.sh --namespace rpa-browser
```

It makes `rpa-browser-metrics` too, the metrics token's Secret, which your monitoring stack reads (section 10). It ends with three lists: what it made, what it kept, and what is still needed. With RPA Control and RPA Queue in the same release, `--control` and `--queue` make their Secrets too ([RPA Control on Kubernetes](../install/rpa-control-kubernetes.md#3-the-secrets)). `--dry-run` prints the lists and makes nothing.

**With External Secrets**, from a secret in AWS Secrets Manager whose value is the token:

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: rpa-browser-token
  namespace: rpa-browser
spec:
  refreshInterval: 1h
  secretStoreRef:
    kind: ClusterSecretStore
    name: aws-secrets-manager   # your store
  target:
    name: rpa-browser-token
  data:
    - secretKey: token
      remoteRef:
        key: rpa-browser/token  # the Secrets Manager secret
```

**The managed example** creates the Secret itself, write-only, from an ephemeral password: skip this step there.

Don't read the Secret back with a Terraform `kubernetes_secret` data source: that copies the token into state.

The gate reads the token at start. After a rotation, restart the pods (`kubectl -n rpa-browser rollout restart deploy/rpa-browser`: each old pod drains first) and update n8n's credential.

**The certificate.** Give the gate a certificate, so the token crosses the cluster network encrypted. The gate then serves `wss://` on port 3000 and HTTPS on the metrics port, with one certificate. The certificate names the Service, `rpa-browser.rpa-browser.svc.cluster.local`, and goes into a TLS Secret of its own, never into the token's Secret:

```sh
kubectl -n rpa-browser create secret tls rpa-browser-tls --cert=rpa-browser.crt --key=rpa-browser.key
```

Pass it as `tls_secret_name = "rpa-browser-tls"` in the module (`tls.existingSecret` in the chart). The pods read the certificate and its key as files that only the gate's user can read. Neither the chart nor the image makes a certificate: take it from your CA, cert-manager included. The gate reads it at start, so after a renewal restart the pods as for a token rotation.

Plain `ws://`, without a certificate, is acceptable only where the network between n8n and the browser is one host's own container network, as in the compose stack of [Your first browser bot](../guides/browser-bot.md#1-start-n8n-and-the-browser). In a cluster, the token, the passwords a `signIn` step types and the pages cross the network in clear.

## 5. Deploy

**Attach (`eks-attach`):**

```sh
cd deploy/terraform/examples/eks-attach
cat > terraform.tfvars <<'EOF'
aws_region           = "eu-west-1"
cluster_name         = "n8n"
namespace            = "rpa-browser"       # holds the token Secret
n8n_namespace        = "n8n"
image                = { repository = "ghcr.io/jb-n8n/rpa-browser", tag = "<version>" }
allowed_egress_cidrs = ["0.0.0.0/0"]       # the sites the browser may open on 80/443
vpc_cidrs            = ["10.0.0.0/16"]     # cut out of the allowed CIDRs, with the cluster's service range
tls_secret_name      = "rpa-browser-tls"   # wss://, leave it out for plain ws://
n8n_url              = "https://n8n.example.com"
EOF
terraform init
terraform plan -out tfplan
terraform apply tfplan
```

Check `n8n_pod_selector` before you apply. Its default admits the workers of n8n's Helm chart released as `n8n` (`app.kubernetes.io/component=worker`). Compare it with `kubectl -n n8n get pods --show-labels`.

**Managed (`eks-managed-terraform-aws-n8n`):** follow [its README](../../deploy/terraform/examples/eks-managed-terraform-aws-n8n/README.md). It installs RPA Queue and RPA Control beside the browser service, so it applies in two steps: a targeted apply for the cluster, the namespaces and the token, then `deploy/scripts/rpa-secrets.sh`, the objects it lists as still needed, the browser's TLS Secret `rpa-browser-tls` and the ConfigMap `rpa-ca`, then the full apply ([Apply order](../../deploy/terraform/examples/eks-managed-terraform-aws-n8n/README.md#apply-order) has the commands, and [Less than the whole shape](../../deploy/terraform/examples/eks-managed-terraform-aws-n8n/README.md#less-than-the-whole-shape) the blocks to delete for the browser service alone). It needs the n8n license key in `TF_VAR_n8n_license_key`. To keep the key out of Terraform state, edit `main.tf` to pass n8n's module input `n8n_license_key_secret_ref` instead, and make that Secret between the two applies. A key that belongs to a tenant other than the default also needs `N8N_LICENSE_TENANT_ID` in `n8n_extra_env`, or activation fails with "reservation ID not found". To run the custom n8n image from section 1, add `n8n_image_repository` to its `module "n8n"` block and set the `n8n_image_tag` variable in your tfvars (the block already sets it).

**Managed on AKS (`aks-managed-terraform-azurerm-n8n`):** follow [its README](../../deploy/terraform/examples/aks-managed-terraform-azurerm-n8n/README.md). The apply order is the same, with two more things. You bring the resource group, the VNet and its subnets, the Windows machines' subnet among them, and n8n's certificate in a Key Vault. You point RPA Control's address at its internal load balancer for the machines, before the apply with a fixed address (`control_private_ip`) or after it, and rewrite it in AKS's `coredns-custom` ConfigMap for n8n. n8n's Azure module refuses every `N8N_LICENSE_` name in `n8n_extra_env` and has no input for the tenant, so this example cannot activate a license key of a tenant other than the default. A new subscription's vCPU quota can be below what the default node size needs: its README says how to pick another.

**Your own root module, or the chart alone:** see the [module README](../../deploy/terraform/modules/k8s-browser/README.md) and the [chart README](../../deploy/helm/rpa-browser/README.md).

After the apply:

```sh
kubectl -n rpa-browser get pods,svc,networkpolicy,pdb,hpa,scaledobject
kubectl -n rpa-browser logs deploy/rpa-browser | head
```

Each pod is Ready once the image's health command succeeds: it reads the health token the gate wrote to `/tmp` at start and asks `/healthz` with it. `/healthz` answers nothing else without that token. The gate's log names its session limit. It never prints a token.

**A failed first install.** When an apply fails after Helm has started the RPA release, for example because a migration Job failed, the next apply stops with `cannot re-use a name that is still in use`. `helm -n rpa-browser list --failed` shows the release. Fix the cause, remove the release with `helm -n rpa-browser uninstall rpa-browser` (the Secrets you made stay) and apply again.

**Which pods may connect.** The NetworkPolicy admits port 3000 only from `n8n_pod_selector` (in `n8n_namespace_selector`). Two n8n features run on other pods:

- **The credential's Test button runs on n8n's main pod.** If the selector admits only workers, the test times out. Either admit the main pod too, for example `n8n_pod_selector = { "app.kubernetes.io/instance" = "n8n" }`, or skip the button and use the connection-check workflow in section 7, which runs where your executions run.
- **Manual executions** run on the main pod unless `OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS=true` (n8n's chart sets it). With worker pools, n8n 2.45.3 runs the manual runs of a project assigned to a pool on that pool's workers, as it does its webhook runs.

## 6. Configure n8n

The setup command creates the **RPA Browser** credential (Browser Server mode, the endpoint, the token, the certificate's fingerprint when you give one, Private Network Endpoint on for a `ws://` endpoint) and the import form **RPA: Import and approve a bot** with that credential on it. It runs the API key way, as queue mode needs ([The setup command](../reference/operator.md#the-setup-command)). Run it again at any time: it reuses what your project has and says so.

1. In n8n, create an API key as the owner or an admin: **Settings → n8n API → Create API key**, with **Scopes** on **All** and the shortest expiry ([how](../reference/operator.md#no-shell-on-n8ns-machine-with-an-api-key)). Revoke it when the command is done.
2. From the repository root, put both secrets into your shell's environment without typing them into a command line, then run the command with the version of the RPA node in your n8n (**Settings → Community nodes**) in place of `<version>`:

   ```sh
   read -rs N8N_API_KEY && export N8N_API_KEY          # paste the key, then Enter
   export RPA_BROWSER_TOKEN="$(kubectl -n rpa-browser get secret rpa-browser-token -o jsonpath='{.data.token}' | base64 -d)"
   npx n8n-nodes-rpa@<version> setup --url https://n8n.example.com \
     --browser-url "$(terraform -chdir=deploy/terraform/examples/eks-attach output -raw browser_endpoint)"
   unset N8N_API_KEY RPA_BROWSER_TOKEN
   ```

   n8n must trust the gate's certificate. With a certificate from a public CA, or from your own CA in `NODE_EXTRA_CA_CERTS` on every n8n pod, it does. Otherwise add its SHA-256 fingerprint, which the credential then pins: `--browser-fingerprint "$(openssl x509 -in rpa-browser.crt -noout -fingerprint -sha256 | cut -d= -f2)"`. The fingerprint is not a secret. After a renewal, run the command again with the new one.

   `terraform output -raw configure_command` prints the same `npx` command with the URL and the endpoint filled in; it expects both variables exported as above and never carries them. The managed example also has `browser_token_command`, which prints the `export RPA_BROWSER_TOKEN=...` line. The command reads both secrets from the environment only and never prints them.

Add `--project-id <id>` to work in the project that will run RPA workflows rather than in your personal project; the id is in the project's URL in n8n (`/projects/<id>/...`). If the **RPA Site Login** of the site you'll automate is in n8n already, add `--site-login "<its name>"` to put it on the import form. Use an `https://` n8n URL: the command refuses `http://` to another machine, because the key and the token would cross the network unencrypted.

The command stops early, with the reason, when the node package isn't installed (n8n doesn't know the credential type). An RPA Browser your project has already keeps its address and token: at a terminal the command asks whether to replace those two, and tests the new ones first.

To set the credential up by hand instead: **+ → New credential → RPA Browser**, Mode **Browser Server**, Endpoint URL `wss://rpa-browser.rpa-browser.svc.cluster.local:3000/`, the token, and the fingerprint in **Certificate Fingerprint (SHA-256)** when n8n does not trust the certificate's CA. Without a certificate, the Endpoint URL is `ws://rpa-browser.rpa-browser.svc.cluster.local:3000/` with **Private Network Endpoint** on.

## 7. First day

1. **Connection check.** Import [`example-connection-check.json`](../../packages/n8n-nodes-rpa/templates/example-connection-check.json) into a new workflow of the project you set up in section 6 (**⋯ → Import → From File**, [Templates](../reference/templates.md)). Pick the **RPA Browser** credential on the RPA node, replace the URL in **Site to check** with the login page of the site you'll automate, and run it. The screenshot proves the whole path: n8n to the browser service, the browser's egress rules, DNS and TLS. If it fails:

   | Message | Cause |
   |---|---|
   | `Could not connect to the browser server at ...` or a timeout | The NetworkPolicy doesn't admit the pod that ran it (section 5), or the service isn't Ready. |
   | `... refused the token ...` | The credential's token doesn't match the Secret, or the pods haven't restarted since a rotation. |
   | `The browser server is version X but this node needs Y` | Image and node package versions differ (section 3). |
   | `busy: No browser session of the browser service at ... was free within the wait of 300 s (no_free_session).` | Every session was in use for the run's whole **Wait for a Free Browser Session**: add capacity (section 8), or check that the scaler adds pods (section 10). |
   | A navigation timeout or a DNS error on the page | The browser's egress: `allowed_egress_cidrs`, `egress_except_cidrs`, or DNS (NodeLocal DNSCache, section 9). The examples set `egress_except_cidrs` from the VPC's and the cluster's ranges (`vpc_cidrs` in `eks-attach`). |

2. **First automation.** Follow the [browser bot guide](../guides/browser-bot.md#3-import-the-sample-bot-and-approve-it) from step 3, on the import form whose address the setup command printed, with an **RPA Redis** credential on the bots that sign in ([Queue mode](../reference/operator.md#queue-mode)), and your own site in place of the sandbox: a Chrome Recorder export of it on the import form, or the self-healing data feed of Part 2. The form needs the site's **RPA Site Login**: if you left out `--site-login` in section 6, make it in n8n (the guide's **Your own site** paragraph), then run the command of section 6 again with `--site-login "<its name>"` (and a new API key if you revoked the first). The sticky notes on each workflow list the credentials to pick.

## 8. Sizing

Every RPA run holds one browser session from its first step to its last, and each session is its own Chromium.

- **Start at 4 sessions per pod on 2 vCPU and 4 GiB**, the chart's defaults (`sessionsPerReplica: 4`, requests `cpu: 2`, `memory: 4Gi`, memory limit `4Gi`, no CPU limit: a throttled browser times out). Then measure with your real sites:
  - Hold 4 sessions on one pod with real workflows (or the load test in section 10) and watch `kubectl top pod` or your dashboards. Watch both: heavy sites run out of memory first, and on a light page the measured limit was CPU ([Capacity: Browser service](../reference/capacity.md#browser-service)). Keep the peak under about 75 % of the limit; if it goes over, lower `sessionsPerReplica` or raise memory.
  - CPU peaks while pages load. Keep the CPU request at about what 4 loading pages use, so the scheduler places pods where they fit.
- **`/tmp`** (`tmpVolume.sizeLimit`, 2Gi) holds Chromium's profiles, downloads and caches. A pod that writes more than the limit is **evicted at once, with no drain**, and its sessions end. Raise it for runs that download large files. With `tmpVolume.medium: Memory` it counts against the memory limit.
- **Capacity on both sides.** Total sessions = `autoscaling.max × sessionsPerReplica` (40 by default). n8n can start at most `workers × worker concurrency` RPA runs at once; keep that at or below the browser's capacity. A run that finds every session in use waits up to **Options → Wait for a Free Browser Session** (300 s unless set, at most 600), asking again about every second, then fails `busy` (`no_free_session`) with nothing written, so excess runs fail rather than hang. The wait comes before the run's **Max Seconds**, and a run that waits holds its n8n worker slot.
- **Nodes.** Browser pods need room on your nodes at `autoscaling.max`: 10 pods at the default 2 vCPU request is 20 vCPU. In the managed example they share n8n's node group; raise its `node_max` together with `browser_max_replicas` (its README shows the arithmetic).
- **Drain time** (`drainSeconds`, 600) should cover your longest run. It sets the grace period (`drainSeconds + 30`).

## 9. Security notes

- **The browser's egress.** The NetworkPolicy allows DNS to kube-dns and `allowed_egress_cidrs` on 80 and 443, nothing else.
  - **List the cluster's own ranges in `egress_except_cidrs`** (`egress.exceptCIDRs` in the chart): the VPC or node range, the pod range and the service range. NetworkPolicy applies after Service translation, so `0.0.0.0/0` on 80/443 opens every in-cluster pod listening on 80 or 443 (an ingress controller, a dashboard, a webhook), though not n8n (5678), Redis (6379) or Postgres (5432) on their own ports. If n8n's database or Redis sits outside the cluster in a private range, list that range too. On EKS the default service ranges are `10.100.0.0/16` or `172.20.0.0/16`; `eks-attach` reads the cluster's and adds `vpc_cidrs`. These ranges cover the cluster's pods, nodes and Services, but not always its API server: see the next point.
  - **The cluster's API server.** NetworkPolicy sees the address the `kubernetes` Service leads to. On EKS that is inside the VPC, so the VPC range covers it. On AKS, and on GKE with Dataplane V2, it is the API server's own address outside the cluster's ranges, and with Cilium no ipBlock range can name it. The browser pods need nothing from the API server and mount no service account token. On Cilium, the chart's CiliumNetworkPolicy denies them the API server on every port (`networkPolicy.cilium.denyKubeAPIServer`, on by default). The chart renders that policy with `egress.fqdns` (`egress_fqdns`), and with `networkPolicy.cilium.enabled: true` without names: set it on a Cilium cluster that has no `egress.fqdns`. The managed AKS example makes the same deny as a resource of its own (`kubectl_manifest.browser_no_api_server` in its `main.tf`), before the release, so it is in place before the first browser pod starts: copy it when you use the module on Cilium without `egress_fqdns`. With another policy engine, list the API server's address in `egress_except_cidrs`.
  - **Metadata addresses are always cut out** of every allowed CIDR: `169.254.0.0/16` (the cloud metadata services, including 169.254.169.254), `fe80::/10`, `fd00:ec2::/32`, `100.100.100.200/32`, `168.63.129.16/32` and `fd20:ce::254/128`.
  - **NodeLocal DNSCache.** Pods that use it send DNS to `169.254.20.10`, not to kube-dns, and the policy would block that. Add `169.254.20.10/32` to `dns_ip_blocks` (`egress.dns.ipBlocks`); it is the only metadata-range address the chart accepts, and only for port 53. The examples (attach and managed) don't expose `dns_ip_blocks`; add it to the example's `module` block.
- **Enforcement.** On AKS, only a cluster made with a network policy engine enforces NetworkPolicy. The managed AKS example sets Cilium in n8n's module (`aks_network_policy`). On EKS, the VPC CNI enforces NetworkPolicy only with its network policy agent on: `aws eks update-addon --cluster-name <cluster> --addon-name vpc-cni --configuration-values '{"enableNetworkPolicy":"true"}'`, or the add-on's configuration in Terraform. The managed example adopts `vpc-cni` as a managed add-on with `resolve_conflicts_on_create = "OVERWRITE"`. Adopting it that way replaces a self-managed CNI configuration (custom environment variables such as warm IP targets or custom networking); if you have one, set `manage_vpc_cni_network_policy = false` and turn the agent on yourself.
- **Domain allowlists.** NetworkPolicy matches addresses only. For names:
  - On Cilium, `egress_fqdns` (`egress.fqdns`) adds a CiliumNetworkPolicy that allows the listed names on 80/443 through Cilium's DNS proxy, and denies the metadata ranges, `egress_except_cidrs` and the cluster's API server on every port, so a name that resolves into them stays blocked.
  - Elsewhere, route the browser's egress through a transparent filtering gateway. The gate doesn't pass proxy settings to the browser, and an explicit forward proxy would also blur the engine's address checks ([n8n operator reference](../reference/operator.md#address-checks-run-in-n8n)).
- **Ingress** on 3000 comes only from `n8n_pod_selector`; on 9464 only from `metrics_from`. The Service never carries 9464, and the gate opens it only with a metrics token, which every scrape must send.
- **The token.**
  - It stays out of Terraform state, Helm values, logs and metrics.
  - **Residual risk:** the gate and Chromium run as the same user (`pwuser`). The run-server and the browsers start without the token in their environment, but a page that escaped Chromium and ran code as that user could read it from the gate's `/proc/<pid>/environ`. With the token it could open sessions on this service, which only n8n's pods can reach. Rotate the token if you suspect a browser compromise.
- **TLS on the gate.** With `tls_secret_name` (`tls.existingSecret`), every port of the pod that leaves the loopback serves TLS: the sessions on 3000 and the metrics on 9464, with one certificate. Without it, the connection between n8n and the browser service carries the token, the passwords a `signIn` step types and the content of the pages in the clear inside the cluster. Whoever can watch that traffic can read them. The key is in a Secret of its own, which the PodMonitor never names, so the monitoring stack never reads it. The chart refuses the token's or the metrics token's Secret as the TLS Secret.
- **Pod hardening:** non-root (uid 1001), no privilege escalation, all capabilities dropped, read-only root filesystem, RuntimeDefault seccomp, no service account token, no service links.
- **Removing or renaming the release** removes the NetworkPolicy at once while old pods may still drain open sessions for up to `drainSeconds`, with unrestricted egress. Scale to 0 or wait until `rpa_browser_sessions_active` is 0 first, or keep a default-deny policy in the namespace.

## 10. Drain, evictions and scaling

**Drain.** A pod being removed gets SIGTERM. Its gate refuses new sessions (`503`, `X-RPA-Browser: draining`) and exits once its sessions end or `drainSeconds` passes. Its readiness probe, the image's health command, fails from the SIGTERM on, so the pod turns not Ready and leaves the Service. Its liveness probe is a TCP check, so a draining pod is not restarted. `deploy/test/kind-e2e.sh` shows it on a kind cluster: the pod stays Terminating while a session is open, is not Ready and no longer serves in the Service's EndpointSlice, and goes about a second after the session closes. Whatever removes pods has to allow `drainSeconds + 30` (630 s by default):

- **cluster-autoscaler** caps scale-down evictions at `--max-graceful-termination-sec`, 600 by default, which is less than 630. Set it to at least `drainSeconds + 30`, or keep it off browser pods with the pod annotation `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` (`podAnnotations`). Karpenter: check its `terminationGracePeriod` on the NodePool.
- **Node drains** go through the PodDisruptionBudget, `maxUnavailable: 1` by default: one pod at a time, and even a single pod can be evicted (it still drains its full grace). Set `podDisruptionBudget.minAvailable` to keep pods serving instead; with it at or above the pod count, evictions wait.
- **Rollouts** add a new pod before the old one drains (`maxSurge: 1`, `maxUnavailable: 0`).

**Scaling modes** (`autoscaling.mode`):

| Mode | When | Signal |
|---|---|---|
| `keda` | Default once a Prometheus is set (`autoscaling.prometheus.serverAddress` in the chart, `autoscaling.prometheus_server` in the module) | Demand: sessions in use plus runs waiting, over capacity, target 0.7 (see below) |
| `hpa-cpu` | Default without Prometheus | CPU at 70 % of the request |
| `none` | Fixed size | `replicas` (in the module, `autoscaling.min`) |

**How `keda` scales.** The service scales on sessions in use plus runs waiting. A run that finds every session in use
waits up to its **Options → Wait for a Free Browser Session** and asks again about once a second. The gate answers each
ask `busy` and counts it in `rpa_browser_refused_total{reason="capacity"}`, so the refusals per second are about the
number of runs waiting. KEDA's query is `(sessions in use + capacity refusals per second) / capacity` over this
release's pods. Draining pods count neither sessions nor capacity. The figure goes above 1 while runs wait, so one step
can add the pods they need. A node older than this release asks less often while it waits, so for its runs the waiting
figure reads low. The chart's README has the exact query.

**Runs that wait for a new pod.** A run waits up to its **Wait for a Free Browser Session** while new pods start. With
room on the nodes, a new pod usually serves within a few minutes of the release filling up (KEDA polls every 15 s, then
the pod starts and turns Ready). The default wait of 300 s covers that, so runs that meet a full release wait for the
new pod instead of failing `busy`. When the cluster must add a node first, the scale-out takes longer: raise the wait,
up to 600 s, on the nodes that may meet it.

How this fits with n8n's workers and the Windows machines is in [Scaling](../guides/scaling.md).

The chart runs at least two pods by default (`replicas: 2`, `autoscaling.min: 2`). The `k8s-browser` module and the
examples default to one (`autoscaling.min = 1`, `min_replicas`, `browser_min_replicas`): set 2 so that a pod that
restarts or drains leaves another serving.

KEDA details that matter:
- **`metrics_from` is required** while the NetworkPolicy is on: it must admit your Prometheus pods to port 9464, or the scrape is blocked and KEDA sees nothing. The module and the chart refuse an empty list in that case. Each entry names pods or namespaces by their labels: an empty selector would admit every pod, so both refuse it.
- **A metrics token is required** for KEDA and for `pod_monitor_enabled`. Without one the gate opens no metrics port, and the module and the chart refuse to go on. Put it in a Secret of its own, because your monitoring stack reads that Secret. Never put it in the gate token's Secret. `deploy/scripts/rpa-secrets.sh` makes it as `rpa-browser-metrics` (section 4), and so does the managed example. By hand:

  ```sh
  printf 'rpa_mt_%s' "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')" \
    | kubectl -n rpa-browser create secret generic rpa-browser-metrics --from-file=metrics-token=/dev/stdin
  ```

  Then set `metrics_token_secret_name = "rpa-browser-metrics"` in the module (`metrics.token.existingSecret` in the chart). The pods read the token as a file, and the PodMonitor sends it on every scrape.
- **With TLS on the gate, the PodMonitor scrapes over HTTPS** and checks the certificate for the Service's name, `rpa-browser.rpa-browser.svc.cluster.local`. When your own CA issued it, put the CA's certificate in a ConfigMap in the browser's namespace and pass it as `pod_monitor_ca_config_map = { name = "rpa-ca" }` (`metrics.podMonitor.caConfigMap` in the chart, key `ca.crt` by default). A scrape config of your own does the same.
- The query selects the labels `namespace` and `app_kubernetes_io_instance`. `pod_monitor_enabled` writes both; a scrape config of your own must write the same two.
- The rate window for runs waiting is five scrape intervals: 75 s at the PodMonitor's 15 s (`metrics.podMonitor.interval` in the chart). If you scrape another way, set that value to your scrape interval.
- `ignoreNullValues` is `false`: with no samples, or every pod draining (capacity 0), the result is empty, the scaler reports an error and KEDA keeps the current replica count. It never scales in on missing data, but it doesn't scale out either until samples come back. With no refusal samples alone the waiting term is 0, so an idle release still scales on its sessions in use.
- With Amazon Managed Prometheus, pass a `TriggerAuthentication` with pod identity as `autoscaling.authentication_ref`, and set `autoscaling.prometheus_extra_metadata`:

  ```hcl
  autoscaling = {
    prometheus_server         = "https://aps-workspaces.<region>.amazonaws.com/workspaces/<id>"
    authentication_ref        = { name = "<TriggerAuthentication name>" }   # kind = "ClusterTriggerAuthentication" for a cluster-wide one
    prometheus_extra_metadata = { awsRegion = "<region>" }
  }
  ```

Alert rules and a Grafana dashboard that read these metrics are in [Monitoring](../reference/monitoring.md).

**Verify scaling after the first apply:**

1. The metrics reach Prometheus. In Prometheus, `rpa_browser_sessions_capacity{namespace="rpa-browser"}` returns one series per pod.
2. The scaler is healthy: `kubectl -n rpa-browser get scaledobject,hpa`. The ScaledObject is `READY True`, and `kubectl -n rpa-browser describe scaledobject rpa-browser` shows no errors. In `hpa-cpu` mode, the HPA shows a CPU percentage, not `<unknown>`.
3. **A load test with N held sessions scales out.** Hold `sessionsPerReplica × current pods` sessions (100 % utilisation) from inside an n8n worker. The worker is admitted by the NetworkPolicy and already has the node's `playwright-core`: the custom n8n image from section 1 installs it under `/opt/n8n-rpa/node_modules` (`docker/n8n.Dockerfile`), and its entrypoint copies it to `/home/node/.n8n/nodes/node_modules`, where a Community nodes install, or a manual install of the release tarball, puts it too. The script takes the first that exists. The token goes through stdin:

   ```sh
   cat > /tmp/hold-sessions.js <<'EOF'
   // Opens N browser sessions, retrying while every session is busy, holds them HOLD seconds, then closes them.
   const fs = require('fs');
   const pw = ['/opt/n8n-rpa/node_modules/playwright-core', '/home/node/.n8n/nodes/node_modules/playwright-core'].find((p) => fs.existsSync(p));
   const { chromium } = require(pw);
   const token = fs.readFileSync(0, 'utf8').trim();
   const n = Number(process.env.N), holdMs = Number(process.env.HOLD) * 1000;
   const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
   (async () => {
     const held = [];
     for (let i = 1; i <= n; i += 1) {
       for (;;) {
         try {
           held.push(await chromium.connect(process.env.ENDPOINT, { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }));
           console.log(new Date().toISOString(), `session ${i} open`);
           break;
         } catch (err) {
           console.log(new Date().toISOString(), `session ${i}: ${err.message.split('\n').slice(-1)[0]}; retrying in 5 s`);
           await sleep(5000);
         }
       }
     }
     await sleep(holdMs);
     await Promise.all(held.map((b) => b.close()));
   })();
   EOF
   kubectl -n rpa-browser get secret rpa-browser-token -o jsonpath='{.data.token}' | base64 -d \
     | kubectl -n n8n exec -i <worker pod> -- env N=8 HOLD=900 \
         ENDPOINT=wss://rpa-browser.rpa-browser.svc.cluster.local:3000/ node -e "$(cat /tmp/hold-sessions.js)"
   ```

   The worker trusts the gate's certificate as n8n does: from a public CA, or from your own CA in its `NODE_EXTRA_CA_CERTS`. Without a certificate, the endpoint is `ws://` and the same address.

   With 1 pod of 4 sessions, N=8 holds 4 at once, then waits on `busy` until a second pod is Ready, then opens the other 4. Watch `kubectl -n rpa-browser get hpa -w`: the replica count rises within a few minutes (the ScaledObject polls every 15 s). When the script closes its sessions, the count falls back after the HPA's scale-down stabilisation (5 minutes by default). Removed pods leave at once because they hold no sessions.

## 11. First-apply checklist

These were checked against documentation, schemas and renders, or on kind, but not on a real cluster. Tick them on the first apply:

- [ ] **NetworkPolicy is enforced.** From a pod that isn't an n8n worker, the gate's port times out: `kubectl -n n8n run np-check --rm -it --restart=Never --image=busybox:1.37 -- nc -zv -w 5 rpa-browser.rpa-browser.svc.cluster.local 3000`. From a worker, the connection check works.
- [ ] **The pod selector matches.** `kubectl -n n8n get pods --show-labels` shows the selector's labels on the workers (for worker pools: `app.kubernetes.io/component=worker-group`, `n8n.io/worker-pool=rpa`).
- [ ] **The credential type is accepted by the public API.** The setup command creates the credential without a schema error.
- [ ] **Pool routing** (managed example): a manual run of a workflow in a pool-assigned project lands on a pool worker. If it doesn't, admit every n8n pod (section 5).
- [ ] **The managed example's first apply:** the `vpc-cni` add-on adoption with `OVERWRITE` leaves pod networking working (pods keep getting IPs, nodes stay Ready), and the token Secret written through `data_wo` exists with a `token` key of 48 characters, while `terraform state show` holds no value for it.
- [ ] **KEDA scales on the demand query**: `threshold: "0.7"` with `metricType: Value` gives the expected replica count in the load test.
- [ ] **No samples keeps the count**: stop Prometheus scraping briefly (or set an impossible label); the ScaledObject reports an error and the replica count stays.
- [ ] **Cilium only:** a deny over the pod range in `egress_except_cidrs` doesn't also block DNS to kube-dns. Cilium's CIDR rules are meant to match only destinations outside the cluster; confirm that names still resolve in the browser pod. Also confirm a name in `egress_fqdns` loads and a name outside it doesn't.
- [ ] **Evictions wait for the drain:** drain a node that runs a browser pod with a session open; the pod stays Terminating until the session ends. With cluster-autoscaler, check `--max-graceful-termination-sec` first.
- [ ] **A rollout with draining pods** (`terraform apply` after an image change) completes while old pods are still draining. Helm's wait looks at the new ReplicaSet, so it shouldn't wait for them.

Settled while building, for reference:
- playwright-core's connect error carries the gate's `503` and `busy` or `draining`, so the engine's wait for a free session works on the error text alone.
- The supervisor never relies on how the run-server handles SIGTERM: it signals the gate first and stops the run-server last, killing it if needed.
- n8n's chart labels for worker pools and the `n8n-io/n8n/aws` registry address were read from their sources at the pinned versions (managed example README).
- The read-only root filesystem with `/tmp` on an emptyDir, `fsGroup` and the probes work: `kind-e2e.sh` runs the chart with them.

## Upgrades

- **Image.** Change `image.tag` (or `digest`) and apply. New pods start first; old pods drain. Keep the image's Playwright version equal to the node package's `playwright-core`: upgrade the node first and the image with it (docs/reference/operator.md, "Version matching"), then the Windows machines ([Compatibility](../reference/compatibility.md#the-windows-package), Upgrade order).
- **Chart or module.** `terraform plan` shows chart template changes too: the module adds a digest of the chart's files to the values.
- **n8n.** Keep n8n at 2.45 or later, and check [Compatibility](../reference/compatibility.md) before you upgrade it.
