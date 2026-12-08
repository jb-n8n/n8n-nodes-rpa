# aks-managed-terraform-azurerm-n8n

An example root module that deploys n8n on Azure Kubernetes Service (AKS) with n8n's own Terraform module, and RPA next to it. It composes two modules:

- **`n8n-io/n8n/azurerm` 0.2.0**, the registry address of [n8n-io/terraform-azurerm-n8n](https://github.com/n8n-io/terraform-azurerm-n8n). Its source is tag `0.2.0`, commit `13ff6ed341a606e67274845519da1c1c51bedf92`. It creates the AKS cluster, PostgreSQL, Redis, Blob storage, an Application Gateway and n8n in queue mode with n8n's Helm chart, and installs KEDA.
- **[`../../modules/k8s-browser`](../../modules/k8s-browser)**, the RPA release in a namespace of its own.

It sets up the whole shape of an RPA install:

- **The browser service**, scaled by KEDA on the sessions in use and the runs waiting.
- **RPA Queue**, the work queues, with two replicas and its admin key.
- **RPA Control**, the control service of the Windows machines, with two replicas, TLS in the pod and an internal Azure load balancer in the machines' subnet.
- **Audit delivery** from RPA Queue and RPA Control to your collector.
- **A Prometheus** that scrapes all three, for the autoscaler and the alert rules.

Each service runs in pods of its own. Chromium never runs in an n8n pod. The example wires a worker pool named `rpa` for the projects that run RPA workflows, and only that pool's workers may open browser sessions.

It is the Azure counterpart of [`eks-managed-terraform-aws-n8n`](../eks-managed-terraform-aws-n8n), with the same shape and the same names. Three things differ: you bring the network, the example sets a network policy engine, and RPA Control sits behind an Azure load balancer.

You can install less than the whole shape: see [Less than the whole shape](#less-than-the-whole-shape).

> **Early alpha.** Worker pools are an early-alpha n8n feature. They need an Enterprise license with the feature **`feat:workerPools`**. n8n's module marks `n8n_worker_pools` as early alpha, subject to change without notice. The chart side (`queueMode.workerGroups`) is not in a numbered chart release yet, so the example pins n8n's official preview build, `1.11.0-preview.workerpools.1`. Read [n8n's worker-pools example](https://github.com/n8n-io/terraform-azurerm-n8n/tree/0.2.0/examples/worker-pools) before you rely on it.

## Requirements

- **Room in the Azure subscription** for what the applies create. A quota that is too low shows up late, after the cluster and the database have been waiting for many minutes, so check these first (**Quotas** in the Azure portal, in the region you use):
  - **Regional vCPUs and the VM family of the nodes.** With the defaults, n8n's module starts 2 nodes in each of its two node pools (`system` and `n8nuser`) of `Standard_D4s_v4` (4 vCPU each). That is 4 nodes and 16 vCPU of the DSv4 family at the first apply. The example lets each pool grow to `aks_node_count_max = 7`, which is 14 nodes and 56 vCPU.
  - **A new subscription** can have as little as 10 vCPU per VM family, and on some subscriptions a family's quota cannot be raised. Then the defaults do not fit, and the apply fails late, when the cluster's nodes are created. Pick a size of a family you have quota for with `aks_node_vm_size`, and a smaller one for the system pool with `aks_system_node_vm_size` if you like. `aks_node_count_min` sets how many nodes each pool starts with (2 unless set). Redo the sum with your size's vCPUs, for the start and for `aks_node_count_max`.
  - **The SKUs** must be offered in your region and zones: `Standard_D4s_v4` for the nodes, `GP_Standard_D2s_v3` for PostgreSQL and `Balanced_B1` for Azure Managed Redis (n8n's module defaults), and a `WAF_v2` Application Gateway.
- **Terraform** 1.13 or later, the Azure CLI (`az login`), `kubectl`, `openssl` and a checkout of this repository on the machine that runs it. The providers reach the cluster with the cluster user's client certificate that n8n's module returns, as n8n's own examples do.
- **The rights of the identity that runs Terraform:**
  - **Owner, or Contributor with User Access Administrator,** on the resource group and on the VNet's resource group. n8n's module and the example create role assignments, and the example defines a role in the VNet's resource group.
  - **Storage Blob Data Contributor** on the resource group. n8n's module turns off the storage account's shared keys and creates its Blob container with Entra ID.
  - **Resource providers.** The provider block registers the ones n8n's module uses. That needs the register permission on the subscription, unless they are registered already.
- **A resource group** for n8n's module (`resource_group_name`). n8n's module creates none.
- **A VNet** (`vnet_id`, with its address space in `vnet_address_space`) with these subnets. n8n's module creates none:
  - `aks_subnet_id`: the AKS nodes and pods. With Azure CNI every pod takes an address of this subnet, so make it /22 or larger.
  - `appgw_subnet_id`: n8n's Application Gateway and nothing else, /24 or larger.
  - `postgres_subnet_id`: delegated to `Microsoft.DBforPostgreSQL/flexibleServers`, for n8n's database.
  - `redis_subnet_id` and `private_endpoint_subnet_id`: private endpoint network policies off. They may be the same subnet.
  - `machine_subnet_id`: the subnet of the Windows machines. RPA Control's internal load balancer takes its address there, and only its range reaches RPA Control. It is a subnet of the same VNet, as AKS places an internal load balancer only in the cluster's own VNet. A network security group on the AKS subnet must let this range in on 443.
  - Keep `172.16.0.0/16` out of the VNet and the networks it reaches. n8n's module fixes AKS's service range there.
- **n8n's certificate in a Key Vault** that uses Azure RBAC: the versioned secret URI in `app_gateway_tls_cert_secret_id`, and the vault in `app_gateway_keyvault_id`. n8n's module grants the Application Gateway's identity **Key Vault Secrets User** on the vault. With an Azure DNS zone for the parent domain (`public_dns_zone_id`), n8n's module writes n8n's A record. Without one, point `n8n_domain` at the Application Gateway yourself.
- **A PostgreSQL server for RPA Queue and RPA Control**, reachable from the AKS subnet, for example Azure Database for PostgreSQL flexible server 16 or later in a delegated subnet of the VNet. Each service gets a database and two roles of its own on it. It may be the server n8n uses, but never n8n's database. Its range is `rpa_database_cidrs`.
- **Three certificates** from a certificate authority you run: one for RPA Control's address (`control_host`, for example `rpa.example.com`), which the machines and n8n trust, one for RPA Queue's name in the cluster, `rpa-browser-queue.rpa-browser.svc.cluster.local`, and one for the browser service's name in the cluster, `rpa-browser.rpa-browser.svc.cluster.local`. For a trial, [the compose page](../../../../docs/install/rpa-control.md#2-the-secret-files-and-env) makes a CA and a certificate with `openssl`.
- **An audit collector** that takes HTTPS, for example your SIEM's intake (`audit_url`, and its addresses in `audit_cidrs`).
- **An n8n Enterprise license** with `feat:workerPools`. n8n's default multi-main topology also needs `feat:multipleMainInstances`. Give it one of two ways. With `n8n_license_key`, n8n's module writes the key into a Kubernetes Secret, so it is in Terraform state. With `n8n_license_key_secret_ref` (the name and key of a Secret you make in n8n's namespace), it stays out of the state. Leave `n8n_license_key` unset then.
- **The licence's tenant.** A key that belongs to a tenant other than the default needs `N8N_LICENSE_TENANT_ID` in n8n's settings. n8n's Azure module refuses every `N8N_LICENSE_` name in `n8n_extra_env` and has no input for the tenant. So this example cannot activate a key of a tenant other than the default.
- **n8n 2.45 or later** (`n8n_image_tag`, default `2.45.3`, [Compatibility](../../../../docs/reference/compatibility.md)). Pools themselves need 2.39 or later.
- **Queue mode.** n8n's module always runs n8n in queue mode: `EXECUTIONS_MODE=queue` on every pod, and manual executions offloaded to workers.
- **The node package on the main pods and every worker.**
  - **From npm:** install `n8n-nodes-rpa` once under **Settings → Community nodes**. `n8n_reinstall_missing_packages = true` makes each pod that starts later reinstall it, pool workers included. The example already sets `N8N_COMMUNITY_PACKAGES_ENABLED=true`. It is an unverified community package (it depends on `playwright-core`), so n8n must allow installing unverified packages.
  - **Or a custom image** with the package baked in, from [`docker/n8n.Dockerfile`](../../../../docker/n8n.Dockerfile) (build context: the repository root). Push it to your registry, add `n8n_image_repository = "<registry>/<repository>"` to the `module "n8n"` block in `main.tf` and set `n8n_image_tag` to your tag. When that tag is not an n8n version, add `n8n_task_runner_image_tag = "2.45.3"` too, or the task runner sidecar's image is not found. It keeps the npm install out of pod start, and the package loads in pool workers and webhook processors although the chart starts them past the image's entrypoint. The image can install the tarball from the [GitHub Release](https://github.com/jb-n8n/n8n-nodes-rpa/releases) instead of building the source (`--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding the tarball>`, [the Kubernetes runbook](../../../../docs/deploy/kubernetes.md#1-before-you-start)).
- **No secrets in `n8n_extra_env`.** Its values are stored in plaintext in the Helm release and in Terraform state. The example refuses names that look like secrets (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `_PASS`, `CREDENTIAL`, `N8N_SMTP_PASS` for example) unless they end in `_FILE`.
- **The rpa-browser image** (`browser_image`), built from `images/browser/` or pulled from GHCR. Its run-server must match the node's `playwright-core` (docs/reference/operator.md, "Version matching"). RPA Queue and RPA Control take the same tag from `ghcr.io/jb-n8n/rpa-queue` and `ghcr.io/jb-n8n/rpa-control`.

## The state file

n8n's module keeps these in the Terraform state: the PostgreSQL administrator password and n8n's encryption key, which it generates, the task runner token, the access keys of its Redis and of its storage account, the license key when you pass it as `n8n_license_key` (with `n8n_license_key_secret_ref` instead, the key stays out of the state), and the cluster user's client certificate and key. On a cluster without Entra ID that certificate has cluster-admin rights. The example reads the cluster once more, to give its identity the role on the two subnets, so its state holds that certificate a second time. So keep the state encrypted and closed to everyone who should not have them, for example in an Azure Storage backend with Entra ID sign-in and shared keys off. The example puts no RPA secret in the state: the browser token is written write-only, and every other RPA Secret is named, never read.

## Apply order

Run the commands from the repository root unless a step says otherwise. On this page the RPA namespace is `rpa-browser` (`browser_namespace`) and the release is `rpa-browser`.

1. Write your settings and initialise:

   ```sh
   cd deploy/terraform/examples/aks-managed-terraform-azurerm-n8n
   cat > terraform.tfvars <<'EOF'
   subscription_id      = "00000000-0000-0000-0000-000000000000"
   location             = "westeurope"
   resource_group_name  = "n8n-rg"
   friendly_name_prefix = "n8nrpa"
   n8n_domain           = "n8n.example.com"
   public_dns_zone_id   = "/subscriptions/<id>/resourceGroups/dns-rg/providers/Microsoft.Network/dnsZones/example.com"
   app_gateway_tls_cert_secret_id = "https://<vault>.vault.azure.net/secrets/n8n-tls/<version>"
   app_gateway_keyvault_id        = "/subscriptions/<id>/resourceGroups/n8n-rg/providers/Microsoft.KeyVault/vaults/<vault>"

   vnet_id                    = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet"
   vnet_address_space         = ["10.0.0.0/16"]
   aks_subnet_id              = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/aks"
   appgw_subnet_id            = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/appgw"
   postgres_subnet_id         = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/postgres"
   redis_subnet_id            = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/private-endpoints"
   private_endpoint_subnet_id = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/private-endpoints"

   browser_image      = { repository = "ghcr.io/jb-n8n/rpa-browser", tag = "<version>" }
   # The sites the browser may open on 80 and 443. The VNet and the service range are always cut out.
   browser_allowed_egress_cidrs = ["0.0.0.0/0"]

   # RPA Queue and RPA Control
   rpa_database_cidrs = ["10.0.48.0/24"]                   # where their PostgreSQL server is
   admin_key_expires  = "2027-01-31T18:00:00Z"             # when both admin keys stop working
   audit_url          = "https://siem.example.com/rpa-audit"
   audit_cidrs        = ["203.0.113.10/32"]                # where audit_url resolves to

   # RPA Control
   control_host      = "rpa.example.com"
   machine_subnet_id = "/subscriptions/<id>/resourceGroups/network-rg/providers/Microsoft.Network/virtualNetworks/n8n-vnet/subnets/machines"
   # Optional: a fixed address of the machines' subnet for RPA Control's load balancer
   # control_private_ip = "10.0.64.10"

   # Optional: who reaches n8n's gateway and the cluster's API, the nodes' size, and tags
   # appgw_allowed_inbound_cidrs  = ["203.0.113.0/24"]
   # aks_api_authorized_ip_ranges = ["198.51.100.0/24"]
   # aks_node_vm_size             = "Standard_D4s_v5"
   # common_tags                  = { owner = "platform" }
   EOF
   read -rs TF_VAR_n8n_license_key && export TF_VAR_n8n_license_key   # paste the key, then Enter (not with n8n_license_key_secret_ref)
   az login
   terraform init
   ```

2. Make the cluster, its node pools, both namespaces, the browser's two tokens and AKS's role on the two subnets, and nothing else yet:

   ```sh
   terraform apply \
     -target=module.n8n.kubernetes_namespace.n8n \
     -target=kubernetes_secret_v1.gate_token \
     -target=kubernetes_secret_v1.browser_metrics_token \
     -target=azurerm_role_assignment.control_load_balancer
   ```

   The first target brings in the cluster, its node pools and the Application Gateway that the cluster's ingress add-on drives. The second brings in the RPA namespace and the token Secret `rpa-browser-token`, the third the metrics token Secret `rpa-browser-metrics`, both written write-only. The fourth gives the cluster's identity the role on the AKS subnet and the machines' subnet, so Azure has it in place well before Helm asks for RPA Control's load balancer. It reads the cluster for that, which also checks the cluster's network against the browser's blocked ranges ([What the example sets](#what-the-example-sets)). None brings in n8n's release or the RPA release.
3. Configure kubectl, with your resource group and `friendly_name_prefix` (the cluster is `<prefix>-aks`). `terraform output -raw kubectl_config_command` prints the command:

   ```sh
   az aks get-credentials --resource-group n8n-rg --name n8nrpa-aks
   ```

4. Make the values RPA makes itself, from the repository root:

   ```sh
   cd ../../../..
   deploy/scripts/rpa-secrets.sh --namespace rpa-browser --control --queue
   ```

   It keeps `rpa-browser-token` and `rpa-browser-metrics`, which step 2 made. It makes `rpa-control` and `rpa-queue`, each with an admin key under `admin-key` and an audit signing key under `hmac-key`, and `rpa-control-metrics` and `rpa-queue-metrics`, each with a metrics token under `metrics-token` and nothing else. No value is shown or written to a file. It ends with the list `still needed`, with the page and heading that say how to make each one.
5. Make what the list names, by hand, in the namespace `rpa-browser`:
   - **The two databases and their roles** on your PostgreSQL server, and the Secrets `rpa-control-database` and `rpa-queue-database`, each with the keys `url` and `owner-url`. Follow [RPA Control: 2. The database](../../../../docs/install/rpa-control-kubernetes.md#2-the-database) and [3. The secrets](../../../../docs/install/rpa-control-kubernetes.md#3-the-secrets), then [RPA Queue: 2. The database and the secrets](../../../../docs/install/rpa-queue-kubernetes.md#2-the-database-and-the-secrets). The cluster runs now, so the one-off psql pod those pages show works for a database in a private subnet.
   - **The database CA ConfigMaps** `rpa-control-database-ca` and `rpa-queue-database-ca`, from your provider's CA bundle (Azure Database for PostgreSQL needs them), with `&sslrootcert=...` in the URLs as those pages show.
   - **The certificates**: `rpa-control-tls` for `control_host`, and `rpa-queue-tls` for `rpa-browser-queue.rpa-browser.svc.cluster.local`.
   - **The browser's certificate**: the TLS Secret `rpa-browser-tls` for `rpa-browser.rpa-browser.svc.cluster.local`, from the same CA. The script does not list it, as plain `ws://` needs none, but this example turns TLS on:

     ```sh
     kubectl -n rpa-browser create secret tls rpa-browser-tls --cert=rpa-browser.crt --key=rpa-browser.key
     ```
   - **The CA ConfigMap** `rpa-ca`, from the public certificate of the CA that issued those three (all CAs in one file when they differ). Prometheus trusts it when it scrapes the browser pods, RPA Control and RPA Queue over HTTPS. Never put a key in it:

     ```sh
     kubectl -n rpa-browser create configmap rpa-ca --from-file=ca.crt=./ca.pem
     ```
   - **With `n8n_license_key_secret_ref`**: the licence Secret in n8n's namespace (`n8n`), which step 2 made. n8n's release in step 6 needs it. Give the key from a pipe so it is on no command line. Its name and key are the ones you gave in `n8n_license_key_secret_ref`:

     ```sh
     printf '%s' "$(cat)" | kubectl -n n8n create secret generic n8n-license --from-file=license-key=/dev/stdin
     ```

     Paste the key, press Enter, then Ctrl-D.

   Then run the script of step 4 again. It makes nothing more and ends with `still needed: none`.
6. Apply the rest:

   ```sh
   terraform -chdir=deploy/terraform/examples/aks-managed-terraform-azurerm-n8n apply
   ```

   It installs n8n, Prometheus, the Cilium rule that denies the browser pods the API server, and the RPA release. Helm waits until every pod is ready and RPA Control's load balancer has an address. When it times out, the pod logs say why: `kubectl -n rpa-browser logs deploy/rpa-browser-queue` and `deploy/rpa-browser-control`. When the load balancer stays pending, `kubectl -n rpa-browser describe service rpa-browser-control` shows the events of AKS's cloud provider, for example a missing right on a subnet.

   When the apply fails after Helm has started the RPA release, for example because a migration Job failed, the next apply stops with `cannot re-use a name that is still in use`. `helm -n rpa-browser list --failed` shows the release. Fix the cause, remove the release with `helm -n rpa-browser uninstall rpa-browser` (the Secrets you made stay) and apply again.
7. Give RPA Control's address its two routes:
   - **For the machines**, point `control_host` at the load balancer's private address, with an A record in a zone the machines resolve, for example a private DNS zone linked to the VNet.
     - **With `control_private_ip`** the address is yours, so you can make the record before the apply.
     - **Without it** Azure picks a free address of the machines' subnet during step 6, so you make the record now. `terraform output -raw control_address_command` prints the command that reads the address (`kubectl -n rpa-browser get service rpa-browser-control -o jsonpath='{.status.loadBalancer.ingress[0].ip}'`).

     The address stays while the Service does.
   - **For n8n inside the cluster**, rewrite `control_host` to `rpa-browser-control.rpa-browser.svc.cluster.local` in CoreDNS, as [TLS in the pod](../../../../docs/install/rpa-control-kubernetes.md#tls-in-the-pod) explains. On AKS the rewrite goes in the ConfigMap `coredns-custom`, which AKS keeps ([Customize CoreDNS](https://learn.microsoft.com/azure/aks/coredns-custom)):

     ```sh
     kubectl -n kube-system patch configmap coredns-custom --type merge \
       -p '{"data":{"rpa-control.override":"rewrite name exact rpa.example.com rpa-browser-control.rpa-browser.svc.cluster.local\n"}}'
     kubectl -n kube-system rollout restart deployment coredns
     ```
8. Set up the RPA Browser credential:
   1. Open n8n (`terraform output -raw n8n_url`) and create an API key under **Settings → n8n API** as the owner or an admin. Install `n8n-nodes-rpa` under **Settings → Community nodes** first, unless your n8n image has it baked in (Requirements).
   2. Export the token and the API key without typing either into the command line, then run the setup command (Node.js 22.12 or later), with the version of the RPA node in your n8n in place of `<version>`:

      ```sh
      eval "$(terraform -chdir=deploy/terraform/examples/aks-managed-terraform-azurerm-n8n output -raw browser_token_command)"   # exports RPA_BROWSER_TOKEN
      read -rs N8N_API_KEY && export N8N_API_KEY   # paste the API key, nothing is echoed
      npx n8n-nodes-rpa@<version> setup \
        --url "$(terraform -chdir=deploy/terraform/examples/aks-managed-terraform-azurerm-n8n output -raw n8n_url)" \
        --browser-url "$(terraform -chdir=deploy/terraform/examples/aks-managed-terraform-azurerm-n8n output -raw browser_endpoint)" \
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
    - **The NetworkPolicies.** From a pod that is not an n8n pool worker, a connection to `rpa-browser.rpa-browser.svc.cluster.local:3000` times out: `kubectl -n n8n run np-check --rm -it --restart=Never --image=busybox:1.37 -- nc -w 5 -z rpa-browser.rpa-browser.svc.cluster.local 3000` ends in a timeout, not `open`. From a browser pod, the API server times out too: `kubectl -n rpa-browser exec deploy/rpa-browser -- node -e "require('net').connect(443,'172.16.0.1').setTimeout(5000,()=>{console.log('timeout');process.exit()}).on('connect',()=>{console.log('open');process.exit()})"` prints `timeout`.
    - **Scraping.** Run `kubectl -n monitoring port-forward svc/kube-prometheus-stack-prometheus 9090`, then open `http://localhost:9090/targets`. The browser pods and both pods each of RPA Queue and RPA Control are up.

## Less than the whole shape

Delete blocks rather than switch them off. Each block in `main.tf` says what it is for.

**Without Windows machines** (browser bots, with work queues):

- In `main.tf`, delete the `control` argument of `module "browser"`, the block `RPA Control: the machines' subnet and its internal load balancer`, and `azurerm_role_assignment.control_load_balancer` from the `depends_on` of `module "browser"`.
- In `variables.tf`, delete the section `RPA Control`.
- In the apply order, drop the fourth `-target` of step 2, run the script with `--queue` only, skip the RPA Control items of step 5, skip steps 7 and 10, and skip the RPA Control check of step 11.

**The browser service alone** (no work queues either):

- Delete what the list above names.
- In `main.tf`, also delete the `queue` argument and the block `RPA Queue and RPA Control: where their database and the audit collector are`.
- In `variables.tf`, also delete the section `RPA Queue and RPA Control`.
- The apply order is then steps 1 to 3 (step 2 without its fourth `-target`), the browser's certificate `rpa-browser-tls` and the ConfigMap `rpa-ca` by hand, then one full `terraform apply`, step 8 and the browser checks of step 11. The example makes both token Secrets itself.

**Without the Prometheus** (scaling on CPU through the metrics-server AKS runs): delete the resource `helm_release.prometheus` and its locals, and in `module "browser"` delete `prometheus_server`, `metrics_from`, `pod_monitor_enabled`, `pod_monitor_labels`, `pod_monitor_ca_config_map`, `metrics_token_secret_name`, every `admin_from` and every `service_monitor`. Also delete `browser_metrics_token`, both the ephemeral resource and the Secret, take `helm_release.prometheus` out of the `depends_on` of `module "browser"`, and drop the third `-target` of step 2. The chart then scales the browser on CPU (`hpa-cpu`).

## What the example sets

**n8n's module.** These inputs:

- `aks_network_policy = "cilium"`, so the NetworkPolicies are enforced (below).
- `n8n_worker_pools = [{ name = "rpa", min_replicas, max_replicas, concurrency, extra_env = [] }]`
- `n8n_reinstall_missing_packages = true`
- The webhook processor's resources: `n8n_webhook_cpu_request = "800m"`, `n8n_webhook_cpu_limit = "1500m"`, `n8n_webhook_memory_request = "1Gi"` and `n8n_webhook_memory_limit = "2Gi"`. Every webhook pod reinstalls the package at boot as well. These are the values n8n's AWS module asks for at plan time when `n8n_reinstall_missing_packages` is on. n8n's Azure module runs the same chart and the same n8n but has no such check, so the example sets them.
- `n8n_chart_version = "1.11.0-preview.workerpools.1"`. Helm reported this chart's digest as `sha256:44c36f4ec8c5512fe9f59393745312231164b262d0a950c321de06b62ecd8011` on 2026-10-22.
- `n8n_graceful_shutdown_timeout = 900` (`n8n_graceful_shutdown_timeout` variable) and `n8n_termination_grace_period` set to that value plus 60. A stopped n8n pod (a rollout, a scale-in, a node drain) waits that many seconds for its running executions before n8n exits, and Kubernetes waits the grace period before it kills the pod. The pre-stop sleep (10 s, the module's default) and the shutdown time must stay below the grace period, which the plus 60 keeps true. It applies to every n8n pod, the rpa pool's workers too. Keep it above your longest RPA run: the wait for a free browser session (300 s unless set, 600 at most) plus **Max Seconds**. Change it here and apply. Never add `N8N_GRACEFUL_SHUTDOWN_TIMEOUT` to `n8n_extra_env` (n8n's module refuses it) and never use `kubectl set env`: n8n's chart already sets that name, and a second entry makes the Deployment refuse the next apply.
- `n8n_extra_env`: `N8N_COMMUNITY_PACKAGES_ENABLED=true`, plus your additions.
- `aks_node_count_max = 7` (`aks_node_count_max` variable), for each of the two node pools. The RPA pods run on n8n's node pools, and n8n's module's capacity check (`autoscaling_maxima_fit_aks_capacity`) counts only n8n's pods. n8n's pods at their maxima request about 22.7 vCPU with the pool and the webhook sizing above. 10 browser pods add 20 vCPU (2 each), and RPA Queue's and RPA Control's four pods 1 vCPU. That is against about 3.6 vCPU per `Standard_D4s_v4` node, less about 0.8 vCPU once for the cluster's own add-ons.
- `create_public_dns_record`, on when you set `public_dns_zone_id`, and `app_gateway_keyvault_role_assignment_enabled = true`.
- `pg_sku_name` (`pg_sku_name` variable), n8n's module's default. If the apply stops with `RegionalAllocationFailed` for n8n's database, set another General Purpose size.
- `aks_system_node_count_min` and `aks_system_node_count_max` (variables of the same names), null unless set, so `aks_node_count_min` and `aks_node_count_max` size the system pool too.
- `appgw_allowed_inbound_cidrs` (`appgw_allowed_inbound_cidrs` variable). Empty by default, which lets the whole internet reach n8n's Application Gateway on 80 and 443. Narrow it when n8n's users and the senders of its webhooks come from known ranges, as a webhook from outside the list fails.
- `aks_api_authorized_ip_ranges` (`aks_api_authorized_ip_ranges` variable). Empty by default, which lets any address reach the cluster's API server, still behind its sign-in. Narrow it to the networks you run Terraform and kubectl from.
- `aks_node_vm_size`, `aks_system_node_vm_size` and `aks_node_count_min`, with n8n's module's defaults (Requirements).
- `common_tags`, on every Azure resource n8n's module creates. The azurerm provider tags nothing by itself. The example's own Azure resources, the role for RPA Control's load balancer and its two assignments, take no tags.

The database keeps n8n's module defaults, `pg_sku_name = "GP_Standard_D2s_v3"` and `postgres_pool_size = 10`. At the pod maxima (main 6, worker 10, webhook 8, the rpa pool 3 with its default maximum) that is 27 x 10 = 270 connections, against the 844 user connections Microsoft publishes for that SKU. n8n's module checks this at plan time (`postgres_pool_size_fits_known_max_connections`). Raise the SKU when you raise a pod maximum far.

Keep the pool's capacity within the browser's: `rpa_pool_max_replicas * rpa_pool_concurrency` should not exceed `browser_max_replicas * 4` sessions. Each open run holds one session. A run that finds no free session waits up to 300 s unless set (**Wait for a Free Browser Session**, 600 at most), then fails `busy` (`details.cause` `no_free_session`).

**Which pods may open sessions.** The NetworkPolicy admits these pod labels in n8n's namespace:

| Label | Value | Source in n8n's chart (`1.11.0-preview.workerpools.1`) |
|---|---|---|
| `app.kubernetes.io/name` | `n8n` | `templates/_helpers.tpl`, `n8n.podLabels`: the chart name (no `nameOverride` from n8n's module) |
| `app.kubernetes.io/instance` | `n8n` | the same helper: the release name, fixed to `n8n` in n8n's module (`n8n.tf`, `helm_release.n8n`) |
| `app.kubernetes.io/component` | `worker-group` | `templates/_worker.tpl`: `worker-group` for a `queueMode.workerGroups` entry, `worker` for the chart's default workers |
| `n8n.io/worker-pool` | `rpa` | `templates/_worker.tpl`: the group's `poolName` |

RPA Queue and RPA Control admit the same pool workers, and n8n's main pod as well (`app.kubernetes.io/component = main`). The main pod runs the RPA Queue Trigger and the credentials' **Test** button.

The browser does not admit the main pod, so the RPA Browser credential's **Test** button times out. Use the connection-check workflow instead. To admit every n8n pod for the Test button, set `n8n_pod_selector = { "app.kubernetes.io/instance" = "n8n" }`.

Manual runs need no such change. n8n's module sets `OFFLOAD_MANUAL_EXECUTIONS_TO_WORKERS`, and n8n 2.45.3 runs a manual run (the editor's **Execute** button) of a workflow in a project assigned to the `rpa` pool on the pool's workers, as it does a webhook run. Both reach the browser.

**The NetworkPolicies are enforced.** AKS accepts a NetworkPolicy and ignores it unless the cluster has a network policy engine, and n8n's module sets none unless asked. So the example sets `aks_network_policy = "cilium"` in `module "n8n"`, as a literal with no variable to turn it off. Of the three engines n8n's module offers, Cilium has the fewest moving parts: it is the data plane itself (Azure CNI powered by Cilium, which n8n's module turns on with it) and takes kube-proxy's place. `azure` and `calico` each run a policy agent of their own beside kube-proxy. The chart's policies use pod selectors, namespace selectors with pod selectors, `ipBlock` with `except`, TCP and UDP ports, and the `Ingress` and `Egress` policy types, with no `endPort` and no named port. Cilium enforces all of these. The example accepts no other engine. The browser's blocked ranges below name the nodes, the pods and the services by their address ranges, so they hold whatever an engine does with addresses inside the cluster. The engine is chosen when the cluster is made: n8n's module notes that moving from Cilium to another engine replaces the cluster. n8n's chart has its own NetworkPolicy, off by default. If you turn it on, it limits n8n's egress to DNS, PostgreSQL, Redis and 443, so the workers can no longer reach the browser on 3000.

**The browser's egress** is `browser_allowed_egress_cidrs` on 80 and 443, plus DNS on 53 to the kube-dns pods in `kube-system`, chosen by label. The NetworkPolicy closes every other port and destination. Three kinds of range are cut out of the allowed ones, so the browser's pages never reach them on 80 and 443 either:

- `vnet_address_space`: the database, Redis and the private endpoints.
- The AKS subnet's range, which the example reads from Azure: every node and every pod, n8n's and Prometheus's included. n8n's module runs Azure CNI on the node subnet, with no pod range of its own, so this range holds them all.
- `172.16.0.0/16`, the service range n8n's module fixes (`aks.tf`, `network_profile`): the cluster's Services.

On AKS the Kubernetes API server has a public address, so a range cannot name it. The example adds one Cilium rule, `rpa-browser-no-api-server`, that denies the browser pods the API server.

Once n8n's module has made the cluster, the example reads it and stops the apply if its network differs from this: another network plugin, a pod range of its own (Azure CNI overlay) or another service range. The metadata addresses are always cut out, Azure's `169.254.169.254` and `168.63.129.16` among them. The browser pods mount no service account token.

**The gate token never enters Terraform state.** An ephemeral `random_password` generates it at plan and apply time. `kubernetes_secret_v1.data_wo` writes it, a write-only argument (Kubernetes provider 3.2.1 or later). To rotate it, raise `data_wo_revision` and apply, restart the browser pods, then put the new token in the RPA Browser credential (the setup command keeps an existing credential's token unless you answer y at a terminal). `browser_token_command` reads the token from the cluster into your shell, never into Terraform.

**RPA Queue** runs two replicas, of which one leads. Its admin key and audit signing key come from the Secret `rpa-queue`, its metrics token from `rpa-queue-metrics`, its database URLs from `rpa-queue-database` and its certificate from `rpa-queue-tls`. Only n8n's pods reach it, inside the cluster. [RPA Queue on Kubernetes](../../../../docs/install/rpa-queue-kubernetes.md) explains every value.

**RPA Control** runs two replicas, of which one leads. It serves TLS itself (`tls_mode = "pod"`) behind an internal Azure load balancer whose address is in the machines' subnet. The Service carries three annotations: `azure-load-balancer-internal: "true"`, `azure-load-balancer-internal-subnet` with the subnet's name, and `azure-deny-all-except-load-balancer-source-ranges: "true"`. The machines' range is the Service's `loadBalancerSourceRanges`, which AKS turns into an allow rule of the cluster's network security group, and the last annotation adds the rule that denies every other source. With `externalTrafficPolicy: Local` (the chart's default) the load balancer keeps each machine's address, and it checks each node's health check port, never the pod. So `/healthz` keeps its token, and the service listener admits the machines' range and n8n's main pod and nothing else. A machine that enrolls waits until an admin approves it (`approve_new_machines = true`). Its admin key and audit signing key come from the Secret `rpa-control`, its metrics token from `rpa-control-metrics`. [RPA Control on Kubernetes](../../../../docs/install/rpa-control-kubernetes.md) explains every value.

**AKS's rights on the two subnets.** AKS's cloud provider makes the load balancer with the cluster's identity (system-assigned, n8n's module's default). It reads and joins the machines' subnet for the load balancer's address, and the AKS subnet for the nodes in its backend pool. n8n's module grants that identity nothing on either, as n8n's own ingress is the Application Gateway. The example defines the role `RPA Control load balancer (<prefix>, <VNet's resource group> in <subscription>)` in the VNet's resource group, a name unique in the tenant, with `Microsoft.Network/virtualNetworks/subnets/read` and `Microsoft.Network/virtualNetworks/subnets/join/action` and nothing else. It assigns the role to the cluster's identity on those two subnets alone.

**Audit delivery.** RPA Queue and RPA Control deliver every audit event to `audit_url`, each signed with the `hmac-key` of its own Secret. Give your collector both keys: `(umask 077 && kubectl -n rpa-browser get secret rpa-control -o jsonpath='{.data.hmac-key}' | base64 -d > hmac-key)`, and the same for `rpa-queue`, in a folder only you can read. Both may connect only to `audit_cidrs` for it.

**The admin keys** work until `admin_key_expires`. After that time both services refuse them. Set a later time and apply again when you need them.

**Scraping.** n8n's module installs no Prometheus. kube-prometheus-stack 94.5.0 runs the Prometheus Operator and one Prometheus in the namespace `monitoring`, without Grafana, Alertmanager, the exporters or the default rules. It scrapes the browser pods through the chart's PodMonitor, and RPA Queue and RPA Control through their ServiceMonitors, each with the metrics token from its own Secret (`rpa-browser-metrics`, `rpa-queue-metrics`, `rpa-control-metrics`). The two ServiceMonitors scrape over HTTPS, check each certificate against its first public host and trust the CA in the ConfigMap `rpa-ca`. The browser's PodMonitor scrapes over HTTPS too, and checks the gate's certificate for `rpa-browser.rpa-browser.svc.cluster.local` against the same ConfigMap. No monitor names a TLS Secret, so the Prometheus Operator never reads a private key. Each of these Secrets holds nothing else, because the Prometheus Operator reads it. The example makes the browser's metrics token like the gate token: generated, written write-only, never in the plan or the state. Each monitor carries `release: kube-prometheus-stack`, the label this Prometheus selects. Each admin NetworkPolicy admits the Prometheus pods and nothing else. The values are in [Monitoring](../../../../docs/reference/monitoring.md). To be told when an alert fires, load the alert rules as a PrometheusRule ([The alert rules](../../../../docs/reference/monitoring.md#the-alert-rules)) and add an Alertmanager of yours.

**Scaling.** KEDA, which n8n's module installs, scales the browser on the sessions in use plus the runs waiting, from that Prometheus, between `browser_min_replicas` and `browser_max_replicas`. RPA Queue's limit for the browser belongs with `browser_max_replicas`, as step 9 of the [Apply order](#apply-order) says.

## Outputs

| Name | Description |
|---|---|
| `n8n_url` | n8n's URL. |
| `kubectl_config_command` | Configures kubectl for the cluster: the `az aks get-credentials` line with the cluster's resource group and name. |
| `appgw_public_ip_address` | The public address of n8n's Application Gateway. Point `n8n_domain` there when you have no `public_dns_zone_id`. |
| `control_address_command` | Reads the private address of RPA Control's load balancer, for `control_host`'s A record (step 7). Null without RPA Control. |
| `browser_endpoint` | `wss://rpa-browser.rpa-browser.svc.cluster.local:3000/` |
| `browser_token_command` | Reads the gate token into `RPA_BROWSER_TOKEN`. |
| `n8n_settings` | Queue mode, the RPA Browser credential settings, the node package and notes. |
| `configure_command` | The setup command (`--url`, `--browser-url`, without `--browser-fingerprint`), with `<version>` to replace by the version of the RPA node in your n8n. It reads `N8N_API_KEY` and `RPA_BROWSER_TOKEN` from the environment and never carries them. |

## Checks

`make -C deploy check` runs `terraform init -backend=false`, `validate` and `terraform test` here, which fetches n8n's module at 0.2.0, plus `tflint`. `tests/plan.tftest.hcl` plans the whole example against mocked Azure, Kubernetes, Helm, kubectl and time providers. A failed check block fails the run, so it proves n8n's module's plan-time checks pass, including the node capacity and the database connections. It pins the network policy engine, the browser's blocked ranges and the cluster network they assume, the Cilium rule that denies the browser pods the API server, the two ways to give the license key, the inputs passed through to n8n's module, RPA Control's fixed address, RPA Control's load balancer annotations, the role and its two subnets, the two replicas of RPA Queue and RPA Control and the `rpa` pool, and it plans the browser module in the two smaller shapes of [Less than the whole shape](#less-than-the-whole-shape). The module's `tests/chart.sh` renders this example's `module "browser"` values (`tests/values/aks-managed.tfvars` there) through the real chart, and checks the Service's annotations and source range, both ServiceMonitors, the ScaledObject and the two Deployments of two replicas. CI runs it on Terraform 1.16.7. This example declares Terraform 1.13 or later, the floor of n8n's Azure module 0.2.0, so the 1.11.4 job skips it. The first real `terraform apply` is a manual step for the owner.
