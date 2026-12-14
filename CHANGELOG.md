# Changelog

All notable changes to `n8n-nodes-rpa`, the `rpa-browser` image and the Windows package. Versions follow
[Semantic Versioning](https://semver.org/); until 1.0, a minor version may change behavior. The node is released with
`v<version>` tags, the image with `browser-v<version>` tags, the Windows package with `desktop-v<version>` tags.

## Unreleased

### Added

- **n8n on Azure Kubernetes Service with n8n's own Terraform module, and RPA next to it.** The new example
  [`aks-managed-terraform-azurerm-n8n`](https://github.com/jb-n8n/n8n-nodes-rpa/tree/main/deploy/terraform/examples/aks-managed-terraform-azurerm-n8n)
  calls `n8n-io/n8n/azurerm` 0.2.0 for the cluster and n8n, and installs the browser service, RPA Queue and RPA
  Control in a namespace of their own, as the EKS example does on AWS. A worker pool named `rpa` runs the RPA
  workflows, and only its workers may open browser sessions. The cluster's network policy engine is Cilium, so the
  NetworkPolicies are enforced. The browser pods reach public pages on 80 and 443 and nothing inside the network,
  and one Cilium rule denies them the Kubernetes API server, which has a public address on AKS. RPA Control gets an
  internal load balancer in the subnet of your Windows machines, with a fixed private address if you give one, and
  AKS admits only that subnet to it. KEDA scales the browser service from a Prometheus the example installs. The
  license key can come from a Secret you make, so it stays out of Terraform state.
- **The chart's Cilium rule has values of its own.** `networkPolicy.cilium.enabled` renders the
  CiliumNetworkPolicy without `egress.fqdns`, and `networkPolicy.cilium.denyKubeAPIServer` (on by default) denies the
  browser pods the cluster's API server
  ([Operator reference](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md)).
- **Every queue made writes the audit event `queue.create`**, from the admin API, the console or `queue-key`, in the
  transaction that makes the queue
  ([Audit events](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/audit-events.md)).
- **Check Only gives the RPA Site Login of an approval.** `approvedVersion.siteLogins` holds the one the approval is
  bound to and the one of this node, and says whether they are the same. The page of Re-Sign an Approval shows both
  for each approval and marks a row where they differ.
- **What the examples' monitoring stack can read** is written out in the
  [monitoring reference](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/monitoring.md): the
  Prometheus Operator of kube-prometheus-stack reads Secrets and ConfigMaps in every namespace, and the page says
  what to do where that is too wide.
- **The desktop support tables have a row for the picture AI repair and failure evidence get**: it works for the WPF
  sample and does not for the WebView2 sample, where they get the window's controls as text and the reason
  ([Desktop support](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/desktop-support.md)).

### Changed

- **A policy that requires approvals must name the keys that make them.** An instance policy with
  `signing.required: true` and no key in `signing.trustedKeys` is not valid, and, as with every invalid policy, no
  RPA operation runs until it is fixed. The message gives the command:
  `npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file>`. `keys trust` adds the first key to a
  policy that lists none. `setup --profile enterprise` always writes the key that approves steps into the policy it
  makes, and `check layout` reports such a policy as a finding. A policy without `signing.required` is unchanged
  ([Instance policy](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/instance-policy.md)).
- **A step with allowed requests (`allow`) is a step that writes.** It takes no `{{var.x}}` in its locators, its
  `when`, its `expect` or their fallbacks, as for `signIn`, `submit` and `download`. The step schema says the same
  ([Steps](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/steps.md)).
- **An allowed Windows app without a `sha256` pin starts only where administrators alone can change it**: the file,
  its folder and every folder above it. Elsewhere `app.launch` is `policy_refused` and names the account and the file
  or folder. `allowUserWritable` now applies only to an app with a pin. A policy that has it on an app without one
  still loads, and the app starts or is refused by where it sits. A pin checks the app's exe file only
  ([Windows guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md)).
- **The Windows runner empties the clipboard of its session before each run begins and when it ends.** On a direct
  install that is the session of the signed-in bot user, so what was copied there before a run is gone.
- **The Remote Desktop client of the unattended sign-in redirects nothing it can turn off**: ports, smart cards,
  devices, audio and, where Windows has the settings, location and text processing, besides the clipboard, printers
  and drives.
- **The browser service's gate accepts Chromium only.** A connection that asks for another browser, in the query or
  in the `x-playwright-browser` header, is refused.
- **The Compose browser service runs on a read-only root file system**, with `/tmp` in memory and its caches under
  it, as the chart and the ECS module run it. The plain `docker run` line in the operator reference does the same.
- **A revoked or expired client key stops at once in RPA Queue.** Revoking a key or one of its values ends the key's
  waiting claims with 401 and no item, and a value that expires ends them within a second. RPA Queue checks the key
  in each transaction that acts for it, and the audit intake does the same before it stores a request's events.
- **RPA Control's console limits the start of a sign-in per address**, as it limits the callback. A sign-in that
  completes does not count.
- **The RPA Redis credential's test reads the instance policy first.** An invalid or unreadable policy refuses the
  test before any connection, as for the other service tests.
- **`quickstart.sh` stops when n8n already has an owner account on data this run made**, before the setup command,
  and says how to start over.
- **The release checks `Get-Rpa.ps1` by its SHA-256** between the build and the release, as it checks the zips and
  the MSI.
- **The fleet guide writes the MSI log into `C:\rpa-setup`**, the folder only administrators and SYSTEM can open
  ([fleet guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md)).

- **The install pages always grant the database owner the `public` schema.** The two `GRANT ... ON SCHEMA public`
  statements for RPA Control's and RPA Queue's databases were marked for PostgreSQL 13 and 14 only. On Azure Database
  for PostgreSQL the service's admin role owns that schema on every version, and the first start failed with
  `permission denied for schema public` without them. They change nothing where the owner has these rights already
  ([RPA Control on Kubernetes](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/rpa-control-kubernetes.md)).
- **A manual run of a pool's project runs on the pool.** The Kubernetes runbook and the AKS example now say what
  n8n 2.45.3 does: with worker pools, a manual run of a workflow in a project assigned to a pool runs on that pool's
  workers, as a webhook run does. Only the RPA Browser credential's Test button still runs on the main pod.
- **The Kubernetes runbook says how to retry after a failed first install**: remove the failed Helm release, then
  apply again
  ([Run it](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/deploy/kubernetes.md)).

### Fixed

- Run Steps and the proof of repaired steps: a browser that stopped answering while a run's session was being set up
  (its context and page) held the run until it answered, past a cancel and, for the proof, past its time limit. The
  setup now ends when the run is cancelled, at the proof's time limit, or after 60 seconds, and the browser is closed.
  The run reports that it was cancelled, or fails `browser_unavailable`.
- Windows package: a start of the runner or the browser host is noted in `start-runner.log` or `start-browser.log`
  also when the file is busy for a moment, for example while a virus scanner checks it. The line was dropped. It is now
  tried again, five times 200 ms apart, before it is dropped, and the program still starts either way.

### Removed

- **The Windows runner's `screenshot` method.** The runner answers a fixed list of methods, and the only picture of
  an app it sends is the covered one of `look`, which AI repair and failure evidence already used. Nothing in the
  node called `screenshot`.
- **RPA Control's `/console/signed-out` route.** Signing out answers with the signed-out page itself. The console has
  two routes without a credential: the start of a sign-in and its callback.

## 0.4.0 (2026-12-07)

The node `n8n-nodes-rpa` 0.4.0, the images `ghcr.io/jb-n8n/rpa-browser:0.4.0` (Playwright 1.63.0),
`ghcr.io/jb-n8n/rpa-control:0.4.0` and, new, `ghcr.io/jb-n8n/rpa-queue:0.4.0`, and the Windows package: the GitHub
Release `desktop-v0.4.0` with `rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip`, `Get-Rpa.ps1` and
`rpa-windows-x64.msi`. 0.4 moves the work queues into RPA Queue, a service of its own that feeds the browser service
and the Windows pools alike, so browser work and desktop work wait, scale and are watched the same way. Every
endpoint of RPA Control, RPA Queue and the browser service asks for a credential, health and metrics included. Run
Steps can keep a work queue item locked for as long as its run lasts, so a lost n8n worker frees its place about two
minutes later. The Windows MSI takes every secret from a file. And what earlier releases left behind is gone: each
node has one version, an approval is signed with a key pair and nothing else, and one command sets n8n up.

- **0.4.0 is installed new. There is no upgrade from 0.3.0 or earlier.** RPA Control and RPA Queue start on empty
  databases, the node needs the Windows package 0.4.0, and in a workflow that holds a node of an earlier version you add
  the node again. The entries under
  [Removed](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/CHANGELOG.md#removed) say what is not carried over.
- **The Windows package, its MSI and the programs and scripts in them are not code-signed.** Each zip and the
  MSI come with a SHA-256 file on the GitHub release, and each zip, the MSI, `Get-Rpa.ps1` and the SBOMs have a build
  attestation: check them as the
  [Windows guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md#12-download-and-check-by-hand)
  and the [fleet guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#1-the-install-command)
  show. Started by hand, the MSI shows as from an unknown publisher. A group policy that sets PowerShell's execution
  policy makes its install fail. AppLocker and App Control allow it by file hash or path, with new rules for each
  release
  ([Application control](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#8-application-control-and-checking-the-package)).
- **Tested on n8n 2.45.3**, the oldest n8n it supports, **and n8n 2.49.9**, n8n's stable release on 2026-12-07: on
  every pull request that changes what the check builds or runs, and every night, a job installs the package into that
  n8n, checks that it loaded the node and every credential, runs the setup command, imports the shipped workflows,
  runs the Hello world example and moves one item through RPA Queue. n8n's beta (2.50.5 that day) runs the same check
  and may fail: it is not supported yet. Supported: self-hosted n8n 2.45 or later in the 2.x line. n8n 3 is not
  supported ([Compatibility](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/compatibility.md)).
- **Not in 0.4, or not yet.** The
  [Limitations](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/limitations.md) page has the whole
  list. The ones most installs meet:
  - Citrix and other remote displays, Java apps, SAP GUI for Windows and on-screen text recognition have no
    equivalent, and a bot runs on the desktop of a bot user of its own, not in a person's session. Desktop steps have
    no loops, right-click, scroll, drag, hover or screenshot step, and drive one app per run.
  - Windows 10 and 11 have no unattended sign-in, and so no RPA Control: bots run there with automatic sign-in or with a
    person who signs the bot user in.
  - A run of Run Steps lasts at most 10 minutes, the wait for a free machine included, and no setting raises it. A work
    queue grants a lock of at most 3,600 s, tries an item 3 times and keeps it 30 days, and none of the three has a
    setting.
  - RPA Control and RPA Queue each run as one replica or two, and only one serves at a time: a second adds
    availability, not capacity. Each needs a PostgreSQL database of its own, and the chart brings none.
  - The compose stack does not offer the console. The Amazon ECS module has no console settings and cannot set
    `RPA_CONTROL_TLS_POST_QUANTUM=require` (the chart can).
  - In the browser service's container the browser runs without its own sandbox, as Playwright starts it in a
    container. Bots whose sign-ins must not share a pod with other bots get a browser service of their own
    ([Accepted risks](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#accepted-risks)).
    TLS to the browser service is offered and is off until you give it a certificate.
  - Signatures are not post-quantum: approvals are Ed25519, a machine's identity is ECDSA P-256
    ([Post-quantum cryptography](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#post-quantum-cryptography)).

### Added

- **RPA Queue**, a second image built from the code of RPA Control (`docker build --target queue images/control`).
  It holds the work queues and nothing else. It takes no enrollment and no machine or worker connection, and has no
  data channels, machine list or pool capacity. A request to one of those paths gets the answer of a path that does
  not exist, and the admin API, the `control` commands and the console refuse enrollment tokens, machines, pools, and
  client keys for pools or read-only keys. Its settings are `RPA_QUEUE_*`, its metrics `rpa_queue_*`, its audit
  events have the source `rpa-queue`, and its files are under `/opt/rpa-queue` and `/var/lib/rpa-queue`. No setting
  turns one image into the other, and each refuses a setting of the other by name.
- RPA Queue and RPA Control: `entrypoint.sh init` makes the first-run files of a single-host stack: a database
  password, and a private certificate authority with one server certificate (default name `rpa-queue` or
  `rpa-control`, or each `--host`). The authority's private key is never written, so nothing can sign a second
  certificate under it. A second run changes nothing, a half-made set is refused with what to do, and
  `init --new-certificate` renews.
- RPA Queue: `entrypoint.sh queue-key <queue>[,<queue>…]`, run inside the container, makes the work queues that do
  not exist yet and one client key that reaches those queues and nothing else, with the admin key off. It prints the
  key alone on stdout and writes a `client-key.create` audit event with the actor `container-command`. Whoever can run
  a command in the container can already read the database password, so this is no new right. Read-only keys and
  audit keys stay with the admin key and the console.
- RPA Queue: every work queue feeds the browser service (`browser`) or one Windows pool (`pool:<name>`), named when
  the queue is made, and each of these has a limit on runs at once that every queue feeding it shares. RPA Queue hands
  out an item only while fewer items are in progress across those queues, so work waits in the queue and not on an n8n
  worker. A free place goes to the queue whose next item has been ready longest, among the queues with a workflow
  waiting for items. A lower limit stops no run. Making a queue takes what it feeds, and the first time also the
  limit: `control queue create <name> --feeds browser|pool:<name> [--limit <n>]`, `queue-key <queue> --feeds …
  [--limit <n>]`, the admin API and a form on the console's Queues page. `control feeds list` and `control feeds set
  <x> --limit <n>` show and change a limit, as does the console.
- RPA Queue: the metrics `rpa_queue_feeds_limit`, `rpa_queue_feeds_in_progress` and `rpa_queue_feeds_demand` (items
  ready now plus items in progress), each by `feeds`, for a browser autoscaler or a tool that powers machines on. The
  audit event `queue.feeds.limit` is written for the first limit and for every change.
- RPA Queue can follow the machines of the Windows pools its queues feed. With `RPA_QUEUE_CONTROL_URL` and
  `RPA_QUEUE_CONTROL_KEY_FILE` (a read-only client key of RPA Control, and `RPA_QUEUE_CONTROL_CA_FILE` for a private
  authority), the replica that leads asks RPA Control every few seconds, and a queue that feeds a pool hands out only
  what the pool's machines can take now, never more than the limit. A machine that is off takes nothing from the
  queue: the items wait untouched, and no attempt or deferral is spent. While RPA Control cannot be asked, refuses the
  key or does not name the pool, nothing is handed out to that pool. A read that gets no answer, or the `503` of the
  RPA Control replica that does not lead, is tried again after half a second and does not replace a good answer of the
  last 15 seconds, so two RPA Control replicas behind one address work. RPA Queue takes a read-only key only: RPA
  Control's `GET /v1/pools` says whether the key that asked is one (`readOnly`), and with any other key the pool is
  `refused`, nothing is handed out to it, and `feeds list`, the console and the log say why. Without the settings a
  pool has its limit alone, as before.
- Every install route can turn pool following on, and each is off by default. Compose: two lines in `.env`, the key in
  `rpa-queue-secrets/control_key` and `docker-compose.pool-follow.yml`, which adds one internal network for RPA Queue
  and RPA Control alone ([RPA Queue: install](docs/install/rpa-queue.md), section 8). The chart: `queue.control.url`,
  `queue.control.keySecret` and, for a private authority, `queue.control.caConfigMap`, with one more NetworkPolicy
  from RPA Queue's pods to RPA Control's service listener ([RPA Queue on
  Kubernetes](docs/install/rpa-queue-kubernetes.md)). Amazon ECS: `control_url`, `control_key_secret_arn`,
  `control_cidrs` and, for a private authority, `control_ca_pem` on the `aws-ecs-queue` module, with one egress rule
  from RPA Queue's tasks to RPA Control's load balancer ([RPA Queue on Amazon ECS](docs/install/rpa-queue-ecs.md)).
  The `k8s-browser` Terraform module: `queue.control` (`url`, `key`, `ca`, `to`), which sets the chart's values. An
  install that does not set them renders exactly as before.
- RPA Queue: `feeds list` in the container, `npx n8n-nodes-rpa control feeds list` from your own terminal,
  `GET /v1/admin/feeds` and the console's Queues page show what each thing fed may run now and, for a followed pool,
  its machines online and its state in words. Two metrics: `rpa_queue_feeds_may_run` and `rpa_queue_feeds_read_up`
  (label `feeds`).
- `npx n8n-nodes-rpa control queue create` takes `--feeds` and `--limit`, for RPA Queue's admin listener.
- `npx n8n-nodes-rpa control feeds list` and `control feeds set <browser|pool:name> --limit <n>` show and change RPA
  Queue's limits on runs at once from your own terminal, through the admin listener. On Amazon ECS, where a task has
  no exec, this is how a limit is changed after the first queue.
- Alert rules for RPA Queue (group `rpa-queue` in `deploy/monitoring/rpa-alerts.yaml`) and a row on the dashboard:
  leader, database, audit, items ready with none in progress, and work waiting at the limit on runs at once. With
  pool following there is one more alert, `RPAQueueCannotFollowPool` (ticket): for 10 minutes RPA Queue had no good
  answer for a followed pool while items for it were ready. `RPAQueueNothingInProgress` stays quiet while a followed
  pool's machines can take nothing, since its items wait on purpose then. The dashboard shows what each thing fed
  may run now against its limit.
- Docs: the monitoring page lists RPA Queue's metrics and alerts. The scaling guide says where queue backlog waits, how
  the browser limit and the autoscaler's ceiling fit together, and what a tool that powers a Windows pool reads.
- A new credential, **RPA Queue**, for the work queue service. The work queue operations, List Review Items and the
  RPA Queue Trigger take it and no other credential. The RPA Queue address is `https://` (`http://` only for `localhost` and
  `127.0.0.1`), and its client key goes only to the address stored with it.
- Setup: `setup --queue <url>` makes the RPA Queue credential and tests it. The client key comes from the environment
  variable `RPA_QUEUE_KEY` or from `--queue-key-file`, never from a flag, and `--queue-ca-file` gives the CA
  certificate. With no other setup option beside it, the run makes only that credential. A profile written with
  `--profile` gets `services.queue`.
- Instance policy: `services.queue` lists the RPA Queue addresses this n8n may reach. A policy that sets
  `services.control` and no `services.queue` refuses every RPA Queue credential, with a message that says to add
  `services.queue`: a policy that limits where client keys go names RPA Queue's addresses too. With
  `audit.clientKeyFile`, `audit.url` may be an address of either list.
- The Helm chart installs RPA Queue with `queue.enabled` (off by default): a migration job, the Deployment, a
  Service that is reachable inside the cluster only, the admin listener, a PodDisruptionBudget, a ServiceMonitor and
  the network policies. Only n8n's pods reach its service listener. Its values have the names of `control:` where the
  meaning is the same, and none of the values that only machines use. The chart refuses a database, a TLS Secret or an
  admin key that RPA Control uses, with a sentence that says what to set. With `queue.enabled` off the chart renders
  as before, and RPA Control's objects are unchanged with both on.
- Terraform module `k8s-browser`: a `queue` input that mirrors `control`, and the outputs `queue_address` (the RPA
  Queue credential's URL in n8n) and `queue_service`.
- Terraform module `aws-ecs-queue`: RPA Queue on Amazon ECS as Fargate tasks behind an internal network load
  balancer that only n8n's security groups reach, with no public address. It has the inputs RPA Queue needs and none
  that only machines use, its own database (an instance of its own, or a URL secret for a server you have) and the
  outputs for n8n, monitoring and scaling. It runs the resources of `aws-ecs-control`, so there is one source, and a
  plan of an existing `aws-ecs-control` install shows no change. An `ecs-queue` example comes with it.
- Docs: RPA Queue on Kubernetes (`docs/install/rpa-queue-kubernetes.md`) and on Amazon ECS
  (`docs/install/rpa-queue-ecs.md`): what you need, the values or inputs, the install, a queue key, the credential in
  n8n, upgrade and removal. The RPA Control page for Kubernetes and ECS no longer has steps for work queues.
- The compose stacks start RPA Queue with n8n: the service, its own PostgreSQL, and a step that makes its database
  password and certificate on the first start. It needs no setting in `.env`, publishes no port, and sits on networks
  that only n8n and its workers share with it. One command makes a queue and the RPA Queue credential in n8n
  (`docs/install/rpa-queue.md`).
- RPA Queue's admin key on compose is off unless two lines in `.env` turn it on, with an end time. The key is a file
  in the folder `rpa-queue-secrets`, readable by its owner only, which only RPA Queue mounts.
- The image `ghcr.io/jb-n8n/rpa-queue` is built, tested, attested and published with each release, as
  `ghcr.io/jb-n8n/rpa-control` is.
- The compatibility check with n8n moves one item through the stack's RPA Queue: it makes a queue and a key, connects
  n8n with the setup command, adds, claims and completes an item, and checks that the browser and the sample site
  cannot reach RPA Queue.
- Docs: RPA Queue in the compose stack (`docs/install/rpa-queue.md`): making a queue, connecting n8n, the volumes,
  backup and restore, a new certificate, an upgrade, the admin key and removal. The RPA Control install page no longer
  has steps for work queues.
- Run Steps has **Steps From**. With **An Approved Bot**, type the bot's name and pick **RPA: Approved steps**: Run
  Steps fetches the newest approved version itself and checks its approval as before. The bot needs no node before Run
  Steps and no mapped Signature, Approved By, Name or Expected Version. **This Node's Input** is the default and what
  every saved node means, so nothing changes for a workflow you have. The new configuration errors of this mode are in
  the errors reference. In this mode Run Steps has no RPA Step Signing slot and never reads that credential, so the
  workflow that runs a bot holds no key that approves steps.
- **Wait for a Free Browser Session (Seconds)** under Options on Run Steps and the quick operations. When every session
  of the browser service is in use, a browser run waits up to 300 seconds by default and at most 600. Max Seconds
  starts once the run has a session.
- Windows: `RpaSupervisor.exe drain [--timeout <seconds>]` takes a machine that dials out to RPA Control out of work
  before it is stopped or restarted, so that no run is lost. The machine takes no new run, the run in progress goes on,
  and the command returns when it has ended. RPA Control shows the machine as Online, busy. `drain --cancel` or a start
  of the service ends the drain. Only an administrator or SYSTEM can drain a machine.
- The pattern `queue-work-items-browser`: it works a queue with browser steps and a Site Login, as `queue-work-items`
  does with desktop steps.
- RPA: Operations has a new setting, **Pools that follow demand**: the pools whose machines are powered off on
  purpose. Their machines are not mailed when they go offline or come back, and every other check stays. It is empty by
  default.
- Docs: a Scaling guide (`docs/guides/scaling.md`): what scales and what waits, the browser service on demand, and how
  a pool of Windows machines follows demand by powering machines on and off, with a drain before each stop. It says
  what to do when n8n scales and the browser service or the Windows machines do not: the two queues and what each
  holds, three steps, and what happens without a work queue.
- A load test of n8n in queue mode with the browser service, and with a pool of Windows machines, at a fixed size (the
  workflow `scaling-load`, repository only, on demand and on a push to a branch `load/scaling**`): a burst of 60 bot
  jobs for 4 sessions, and the same burst for 2 simulated machines, started directly and through a work queue, with
  n8n at a fixed size and with workers added while its queue grows. Started directly, 3 of 60 jobs failed `busy` with
  2 workers and 10 with 6. Through a work queue with the limit at the sessions, all 60 were done and no run waited. On
  the pool, RPA Control gives a free machine to the run that waited longest: started directly, none of 60 jobs failed
  `busy` with 2 workers and 30 did with 6. Through a work queue with the limit at the machines all 60 were done. With
  both machines off for the first minute, a queue that follows the pool handed out nothing and spent no attempt and no
  deferral. Following a pool cost about 8% of the time with bots of 10 seconds. The numbers are on the
  [Capacity](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/capacity.md#n8n-in-queue-mode-with-bots-at-a-fixed-size)
  page, and the Scaling guide has a short table of them. The guide and the operator page now also say that the wait
  for a free browser session has no order, that a run refused `busy` can look like a success in n8n when the node's
  error output is on, and that the executions that add queue items are a short spike in n8n's own queue.
- Alert rules (`deploy/monitoring/rpa-alerts.yaml`) and a Grafana dashboard (`deploy/monitoring/rpa-dashboard.json`)
  for the browser service and RPA Control: runs waiting for a browser session or a machine, no capacity, a refused
  token, the leader, the database, the audit backlog. They are plain files for any Prometheus and Grafana, with no
  chart value. The new page `docs/reference/monitoring.md` lists the metrics of both services, says what to do first
  for each alert, and gives the CloudWatch expression for runs waiting on Amazon ECS.
- RPA Queue counts how often each work queue item was deferred (migration 0014) and shows the count wherever it shows
  attempts. A defer may name `maxDeferrals`: an item that was deferred that often already goes to review with the
  reason `deferred` and an alert, and keeps its attempt. "Run it again" sets the count back to 0.
- RPA Control shows each pool's capacity: active machines, machines online and free, runs waiting and the longest
  wait. It is on the console's Machines page, in `GET /v1/admin/pools` and in `control pools`.
- **Send to Review After (Deferrals)** on Defer Queue Item. List Review Items outputs `deferrals`.
- RPA Control: `GET /v1/pools` on the service listener gives a client key the capacity of its pools (machines online
  and free, runs waiting, the longest wait), answered by the replica that leads.
- RPA Control: read-only client keys (`control key create --read-only --pools <p,…>`, or **Read-only key** on the
  console). Such a key reads the machines and the capacity of its pools and nothing else: it opens no run and reaches
  no queue. It is for a tool that powers Windows machines on and off with demand, which then needs neither the admin
  key nor the admin listener (migration 0015).
- RPA Queue: a client key reads one item of a queue it names, by the id the add answered
  (`GET /v1/items/<id>`) or by its own reference (`GET /v1/queues/<queue>/items?reference=<text>`): status, attempt,
  deferrals, failure kind, the review reason, times, result and error text. The payload comes only with
  `payload=true`, and that read is written to the audit trail as `queue.peek`. An item of a queue the key does not
  name gets the answer of an id that does not exist.
- RPA Queue: the answer of complete, extend and defer, and of the read above, has `final`: `true` when the service
  does nothing more with the item by itself (`done`, `failed`, `review`).
- The RPA node: **Get Queue Item** reads one item of a work queue as RPA Queue has it now, by its reference or by the
  id the add gave: its status, whether it is final, its result and error text, and its payload with **Include
  Payload**. A workflow uses it to answer what happened to work it added. An item the queue does not hold comes out
  of the error output as `not_found`. The node has seventeen operations now.
- RPA Queue: `control items <queue> [--status <status>] [--after <id>]` shows a queue's items of one status, the ones
  that wait unless `--status` says otherwise, with the reason for an item in review. It never shows a payload, a
  result or an error text. The admin API's list gives `reason` for items in review.
- RPA Queue: `control item cancel <id>` (`POST /v1/admin/items/<id>/cancel`) ends an item that waits, `new` or
  `deferred`. It becomes `failed` with the new failure kind `cancelled` and is never handed out. An item a bot holds
  cannot be cancelled, and of a cancel and a claim of one item exactly one wins. The audit event is
  `queue.item.resolve` with `reason: "cancel"` (migration 0019).
- RPA Queue: the metric `rpa_queue_oldest_ready_seconds` by `queue` says how long the oldest item that can be handed
  out has waited, and the alert `RPAQueueItemWaitingLong` fires when that passes an hour for 5 minutes.
- The work queue patterns (`queue-work-items`, `queue-work-items-browser`) tell whoever asked. Once an item is final
  (done, failed or in review), **Tell the requester** hands its queue, id, reference, status, failure kind, result,
  error and payload to a workflow you pick. It is an Execute Workflow node that ships turned off with no workflow
  chosen, is not waited for, and comes after Complete or Defer, so a failure to tell never changes an outcome. RPA
  has no notifier: n8n does the tracking and the telling.
- A new pattern, `queue-submit-and-status` (`workflow new --pattern queue-submit-and-status`). One webhook takes a
  request, adds it to a work queue and answers at once with its id and reference. A second webhook answers its
  status by reference: 200, 404 when the queue holds no such item, or 503 when RPA Queue could not be asked. Both
  ask for a Header Auth credential, a request sent twice with one reference adds one job, and no answer holds the
  payload or an error text. The guide has a new section, "Track a job and tell who asked".
- `deploy/scripts/rpa-secrets.sh --namespace <namespace> [--control] [--queue]` makes the Secrets of the values RPA
  generates: the browser token, and one Secret per service (`rpa-control`, `rpa-queue`) with the admin key and the
  audit signing key. It never replaces a Secret that exists and never prints a value, and it lists what is still
  needed from you. The install pages use one Secret per service, which takes the objects made by hand from 13 to 8.
- The EKS example with n8n's Terraform module (`deploy/terraform/examples/eks-managed-terraform-aws-n8n`) sets the
  whole shape: RPA Queue and RPA Control with two replicas each, browser autoscaling with KEDA, a Prometheus that
  scrapes all three, both admin keys and audit delivery. Its README gives the apply order and the blocks to delete
  for less. It uses n8n's module at 0.6.0 and needs Terraform 1.13 or later. The time a stopped n8n pod gives its
  running executions is the variable `n8n_graceful_shutdown_timeout` (900 seconds), which a later apply can change.
  The database is a `db.t3.medium`, sized for the connections of the example's pods at their maxima.
- Windows: `RpaPolicy.exe` takes `--yes` and `--policy` when it runs as the SYSTEM account, so a management tool can
  allow an application without anyone at a console. As SYSTEM with nobody to answer and without `--yes`, it changes
  nothing and ends with exit code 1.
- Windows: the MSI takes every secret from a file, so none is on a command line, in a management tool's record of
  the command or in Windows' process auditing. `ENROLLMENT_TOKEN_FILE` holds the enrollment token,
  `BOTPASSWORD_FILE` the password of an existing bot user, and `PROXY_CREDENTIAL_FILE` the proxy's user name on its
  first line and its password on its second. Each is the full path of a file on a local drive, at most 4 KiB, in a
  folder only administrators can change. The MSI reads each file once as the account that started the install, never
  shows a value in a log, and does not delete the file. A file that cannot be used stops the install with 1603 and a
  log line that names the property. The fleet page has the command and the table of properties.
- **Keep Queue Item Locked** on Run Steps. With it on, Run Steps keeps the claimed work queue item locked while it
  waits and runs: it sets a 2-minute lock as it starts and renews it every 40 seconds. When the n8n worker that runs
  the item is lost, the item goes to `review` about 2 minutes later and its place in the queue's limit is free again.
  With a fixed lock the item held its place until that lock ran out, up to an hour. It needs **Item ID**, **Lock
  Token** and the RPA Queue credential on Run Steps, and it does not work with **One Session for All Items**. When RPA
  Queue answers a renewal `lock_lost`, the run stops at once and the item fails `lock_lost`. The guide for long work
  has the cases.

### Changed

- **Windows: an unattended machine always dials out to RPA Control, and the RPA Supervisor listens on no address.**
  The supervisor signs the bot user in for a run that RPA Control opens, and once at the end of the install. That
  first sign-in goes through a local signal (`RpaSupervisor.exe sign-in`) that only SYSTEM and administrators may
  raise, and it ends when the runner in the bot user's session has answered, so the first run finds the runner
  started. In an unattended install the runner listens on `127.0.0.1` only. `-Unattended` without `-ControlUrl` is
  refused before anything changes, and on Windows Server an install for a new bot user with no sign-in mode needs
  `-ControlUrl` or a signed-in mode (`-AutoSignIn`, or `-UserPassword` with a person signing in). A direct install,
  where n8n connects to the machine, is for a signed-in bot user. `rpa enroll` enrolls again a machine that dials out
  already, and refuses a direct install: uninstall it and install again with `-ControlUrl`.
- **Every endpoint of RPA Control, RPA Queue and the browser service asks for a credential**, health and metrics
  included. A caller without one gets a refusal and nothing else.
  - **Health.** Each service makes a health token when it starts and writes it to a file that only its own user can
    read (`RPA_CONTROL_HEALTH_TOKEN_FILE`, `RPA_QUEUE_HEALTH_TOKEN_FILE`, `BROWSER_GATE_HEALTH_TOKEN_FILE`, each with a
    default under `/tmp`). `/healthz` answers only to that token and gives `401` otherwise, the same in every state.
    Each image has a health command that reads the file: `node /opt/rpa-control/healthcheck.mjs`,
    `node /opt/rpa-queue/healthcheck.mjs` and `node /opt/rpa-browser/gate/healthcheck.mjs`. The images' `HEALTHCHECK`,
    the chart's readiness probes and the ECS container health checks run it. You set nothing for this.
  - **Metrics.** `/metrics` answers only to a metrics token you make (`rpa_mt_` and at least 43 base64url characters)
    and give as a file: `RPA_CONTROL_METRICS_TOKEN_FILE`, `RPA_QUEUE_METRICS_TOKEN_FILE`,
    `BROWSER_GATE_METRICS_TOKEN_FILE`. Without one, RPA Control and RPA Queue answer `401` and the browser service
    does not open its metrics port, which was open by default before. On Kubernetes each token is in a Secret of its
    own, because the monitoring stack reads it: `control.metricsToken.existingSecret`,
    `queue.metricsToken.existingSecret` and `metrics.token.existingSecret` in the chart, `metrics_token_secret_name`
    in the `k8s-browser` module. The ServiceMonitors and the PodMonitor send the token, and the chart refuses a
    monitor or KEDA without one. `deploy/scripts/rpa-secrets.sh` makes `rpa-browser-metrics`, `rpa-control-metrics` and
    `rpa-queue-metrics`.
    On ECS, `metrics_token_secret_arn` gives RPA Control and RPA Queue theirs. The metric names, labels, alert rules
    and the dashboard are unchanged.
  - **Load balancers.** A network load balancer checks TCP. An application load balancer in front of RPA Control
    expects `401` from `/healthz`. The container's own health check decides whether a task or pod is healthy.
  - **The browser container** starts its browser server through a launcher that answers `404` to every plain request,
    so nothing in the container can learn the server's path. The gate checks the token before it gives any other
    answer to an upgrade, and its limits on connections that have not authenticated apply without TLS too.
  - **The console** of RPA Control and RPA Queue serves its stylesheet inside the page and sends a caller without a
    session to the sign-in page for every path. A replica that does not lead checks the admin key itself before it
    passes a request on.
  - **Credential tests in n8n.** The RPA Control and RPA Queue credentials test with one request that carries the
    key. Windows machines take a `401` from `/healthz` with the service's error body as proof that RPA Control
    answers at the address.
- **The admin listener of RPA Control and RPA Queue serves TLS** when the service has a certificate
  (`RPA_CONTROL_TLS_CERT_FILE`, `RPA_QUEUE_TLS_CERT_FILE`) and the admin listener is not on loopback. There is no
  setting for it. The admin key, the console session and the metrics token then cross the network encrypted, as the
  client keys on the service listener do. A service without a certificate (behind a proxy or load balancer that ends
  TLS) is unchanged, and [what crosses a network in clear](docs/reference/security.md#what-crosses-a-network-in-clear)
  lists what that means.
  - **In the container** the health command, the `control` commands and a replica that passes a request on to the
    leader trust the certificate file and nothing else, and check the certificate against the first name in
    `RPA_CONTROL_PUBLIC_HOSTS` or `RPA_QUEUE_PUBLIC_HOSTS`.
  - **Chart.** The ServiceMonitors scrape over HTTPS and check the certificate's name. With a private CA, give the CA
    in a ConfigMap: `control.serviceMonitor.caConfigMap` and `queue.serviceMonitor.caConfigMap` (`name`, `key`), or
    `service_monitor.ca_config_map` in the `k8s-browser` module. A monitor never names the Secret that holds the key.
    An Ingress for the console needs an HTTPS backend ([the console](docs/install/rpa-control-console.md)).
  - **From your computer.** `npx n8n-nodes-rpa control` takes `--ca-file` (a CA or the certificate the listener
    serves) and `--tls-name` (the name in the certificate, for a port forward).
- **The browser service can serve TLS from the chart and the Terraform modules**, so the token, the pages and what a
  step types cross the network encrypted (`wss://`). It is off until you give a certificate, and plain `ws://`
  installs are unchanged.
  - **Chart.** `tls.existingSecret` names a Secret of type `kubernetes.io/tls` for the Service's name
    (`certKey`, `keyKey`). The chart refuses the Secret of the token or of the metrics token. The `k8s-browser` module
    takes `tls_secret_name`.
  - **Metrics.** With a certificate the metrics port serves TLS too and listens where the session port listens. It
    was plain on `127.0.0.1` in that case before. The PodMonitor scrapes over HTTPS and checks the certificate's
    name, with your CA from `metrics.podMonitor.caConfigMap` (`pod_monitor_ca_config_map` in the module). It never
    names the Secret that holds the key.
  - **ECS.** `tls_certificate_secret_arn` and `tls_key_secret_arn` in the `aws-ecs-browser` module. The container
    starts through a short shell that writes both to files only the image's user reads
    ([The certificate](deploy/terraform/modules/aws-ecs-browser/README.md#the-certificate)).
  - **n8n.** Nothing changes in how n8n trusts the browser service: a CA the n8n process trusts, or the
    certificate's fingerprint in the RPA Browser credential. `npx n8n-nodes-rpa setup` takes
    `--browser-fingerprint` with a `wss://` `--browser-url`.
  - **The EKS example** turns TLS on with the Secret `rpa-browser-tls`, and its browser scrape trusts the same
    ConfigMap `rpa-ca` as the other two.
- The work queue patterns (`queue-work-items`, `queue-work-items-browser`) set **Items at Once** to 100, its most, so
  the limit on runs at once you give the queue decides how many items run. Lower Items at Once only to keep one
  workflow below the limit. A workflow built from a pattern earlier keeps the value it has, and the RPA Queue Trigger
  itself is unchanged.
- Work queues live in RPA Queue, and RPA Control connects the Windows machines and has no work queues. Its service
  listener answers the queue, item and review paths as paths that do not exist. Its admin API, the `control` commands,
  the console and `entrypoint.sh queue-key` refuse work queues and client keys for them in one sentence (`409
  queues_off`), as RPA Queue refuses machines. Every work queue feeds something (migration 0018).
- RPA Queue and RPA Control each need a database of their own. A database records the service that migrated it first,
  and the other service refuses to migrate it or to start on it (migration 0016). Both refuse a database of an earlier
  release.
- The queue patterns of `workflow new` (`queue-add-items`, `queue-work-items`, `queue-work-items-browser`) use the RPA
  Queue Trigger and the work queue nodes with the RPA Queue credential. Run steps of the desktop pattern keeps RPA
  Control for the machines and waits at most 30 seconds for a free machine. The two work patterns have no Extend
  step: their **Run steps** has **Keep Queue Item Locked** on, so an execution that is lost while it runs holds its
  item for about 2 minutes and not an hour.
- A run's small messages go out at once. The node's connections to the browser service over TLS, to a Windows runner
  and to RPA Control, and the browser service's own connections for a session, send each message without waiting to
  fill a packet (`TCP_NODELAY`). A browser run over TLS is about half a second quicker for it, and uses a little more
  CPU on the n8n worker and in the browser pod.
- Setup: `--control` connects the Windows machines.
- The workflow file Import Steps writes and every `workflow new` pattern run the bot with Run Steps' **Steps From**
  set to **An Approved Bot**. A bot has one node less (no **Get active steps**) and no mapped Signature, Approved By
  or Expected Version. Workflows made before keep running as they are. What changes with it:
  - In an imported workflow **Run steps** has **Execute Once** on, so it still runs once however many items reach it.
    With many accounts **Get accounts** has it instead. When you put your own accounts node before **Run steps**,
    turn **Execute Once** off on **Run steps**.
  - In the queue worker patterns, a call of **RPA: Approved steps** that is refused is now a Run steps error, which
    **Complete system failure** records on the item. Before, the execution failed and the item went to review when
    its lock ran out.
  - A step list whose name holds `{{` keeps a **Get active steps** node, because Bot Name takes only plain text.
- `check layout` counts a Run Steps node with **An Approved Bot** as a caller of **RPA: Approved steps**, as it counts
  an Execute Workflow node, and `check layout --fix` and `setup --profile enterprise` put its workflow on the list of
  callers.
- The scheduled bot example and the one-time sign-in code workflow run an approved bot the same way. The example has
  17 nodes where it had 19: **Get active steps** is gone, and so is **Settings**, which held only the bot's name. The
  name is typed once, in **Bot Name** on **Run steps**, and the run log and the alerts read it there. The sign-in
  code workflow loses **Get app steps** and the `appSteps` setting.
- The setup command moves a copy you installed to the new shape when it updates it. It keeps the workflow you picked
  and the bot's name you set, and says in its output what it could not keep, for example a name that was set with an
  expression, which Bot Name does not take. It takes an RPA Step Signing credential off that Run steps, which no
  longer reads it, and says so in a note. The update copies no key.
- `check layout` names one fix for a workflow that reads the steps table itself: delete its Data Table node and set
  **Steps From** on its Run Steps node to **An Approved Bot**.
- The browser service scales on sessions in use plus runs waiting, over capacity. Before, it scaled on sessions in use
  alone, which never reads above full, so a burst of runs added replicas slowly. The Helm chart's KEDA query and the
  ECS module's target tracking both use the new figure, with no new setting. Runs waiting are the gate's capacity
  refusals per second. The gate's CloudWatch line adds `CapacityRefusals`. On ECS a scale-out takes several minutes:
  set Wait for a Free Browser Session to 600 for runs that should wait for it.
- The Kubernetes and Amazon ECS runbooks set n8n up with the setup command (`setup --url <n8n address> --browser-url
  <ws-url>`, with an API key), and the Terraform `configure_command` outputs print that command. The first-day
  connection check is imported from `example-connection-check.json` by hand.
- Docs: n8n worker settings for long runs (shutdown time, concurrency, execution timeout) in the operator reference.
- Docs: measured numbers for the browser service on the capacity page (memory and CPU for each session, the busy
  answer, a freed session going to a waiting run, a stop with sessions open) and a sizing rule from them. The new
  workflow `browser-load` measures them weekly and on demand.
- `make -C deploy check` also checks the alert rules, and needs `promtool` for it.
- A Run Steps node set to **A Windows desktop app** no longer offers the options that do nothing there: Viewport, Also
  Allow These Sites, Allow Private Network, One-Time Code Workflow, Code Timeout, Login Breaker Reset Key, Debug
  Trace, the row checks and Deliver Unconfirmed Rows. Import Steps set to it no longer offers Viewport, Login Breaker
  Reset Key and Debug Trace, and still offers the others. n8n leaves out the value of a hidden option, so a desktop node
  saved with a row check or with Deliver Unconfirmed Rows, which was refused before, now runs without it.
- Run Steps shows a hint when a run did not use the RPA Step Signing credential attached to it, and says to take it
  off the node.
- The load workflows start on their own branch prefixes: `load/queue**` for `queue-load`, `load/browser**` for
  `browser-load`.
- A browser run that finds no free session within the wait fails with `busy` (`details.cause` `no_free_session`,
  `details.nothingWritten` `true`, audited as refused). Before, it failed with `browser_unavailable` after 60 seconds. A
  workflow that branches on `browser_unavailable` to catch a full browser service must branch on `busy`. A browser
  service that cannot be reached is `browser_unavailable` as before.
- A desktop run with no free machine also carries `details.cause` `no_free_machine`. `details.controlError` is unchanged.
- The RPA Control credential's test names an audit key or a read-only key as what it is and says which key the
  credential needs. Before, it said to test again.
- Compose: the profile that starts RPA Control and its database is now `control`. `--profile desktop` is gone.
- Console: on the resolve page of an item deferred too often, "Run it again" is no longer styled as a risky action.
- While a run waits for a browser session the node asks again about every second. Before, it backed off to 5 seconds.
- `queue-work-items` defers a run refused for lack of capacity for 60 to 120 seconds, and sends the item to review after
  30 deferrals. The RPA: Operations mail names the reason `deferred`.
- The setup command's help starts with the options most installs use, with example lines, then one-off tasks, then the
  rest. No option changed.
- A signing key made by the setup command or by `keys rotate` gets a Key ID of its own:
  `approvals-<date>-<first 6 characters of the fingerprint>`. Before, it was the date alone, so two keys made on one day
  had the same Key ID and Run Steps stopped with a configuration error until one was renamed. Existing keys keep their
  Key IDs.
- Docs: rotating the signing key is described once, as numbered steps with the `keys` commands, under "Rotate the
  signing key" in the security reference. `setup --replace-signing-key` is for a lost key.
- Docs and texts: every page, the RPA Control credential's notice, the command summaries and the UiPath import's
  messages say that work queues are in RPA Queue and that RPA Control connects the Windows machines. The architecture
  page and the threat model show RPA Queue as a service of its own. The capacity page has numbers for queues that
  share a limit.
- **RPA: Operations** mails the items in review in RPA Queue: its **List review items** reads RPA Queue. `setup
  --alerts` puts the project's RPA Queue credential on it when there is exactly one. Without the credential the list
  is off and sends nothing.
- The UiPath import writes work queue nodes that read the RPA Queue credential, with the credential left to pick.
- RPA Queue credential: its test says when the address is RPA Control's, and does not send the client key there. The
  two services take the same kind of key, and until now nothing said which one a credential pointed at.
- `npx n8n-nodes-rpa control key create --queues`, for a key with no pools, says to paste the key into the RPA Queue
  credential or to give it to `setup --queue`. It named the RPA Control credential.
- RPA Control: `rpa_control_runs_waiting` and `rpa_control_machines` are by pool (`pool` label, and `status` for the
  machines), one sample per pool, `0` when nothing waits. The waiting number counts the runs in the line of the
  replica that leads, as `control pools` shows them. It no longer counts a run whose machine is opening its data
  channel or a resume. The alert `RPAControlRunsWaiting` names the pool. The admin listener's `/metrics` now
  carries pool names in that label, as RPA Queue's carries queue names.
- The RPA Queue Trigger and the audit sender ask about every 30 seconds once a minute has passed in which no replica
  of the service led. The first minute is as before, and the first other answer brings the quick tries back.
- RPA Control on Docker Compose: every secret file is readable by its owner only (mode 600) and owned by the user of
  the container that reads it. RPA Control reads `database_password`, `tls_key.pem`, the admin key, the audit key and
  the metrics token as user id 1000. Its database reads the password from a file of its own, the new
  `postgres_password` in the same folder, as user id 70. The install page gives the `chown` lines for a Linux host
  whose user id differs, and the commands on every page make a secret file readable by its owner only from the start.
- RPA Queue and RPA Control: the log redacts metrics tokens and health tokens wherever they appear, as it does the
  other keys and tokens. The `control` commands and the setup commands refuse one on a command line.
- `deploy/scripts/rpa-secrets.sh` says, beside the audit key's chart value, that it goes together with
  `<key>.audit.url`: the chart refuses one without the other.

### Fixed

- RPA Queue Trigger: items handed out at the instant the trigger stops (a workflow switched off, n8n shutting down)
  go back to the queue. They stayed in progress until their lock ran out and then waited for a person in review.
- The RPA node: n8n's rule for which credentials a node uses agrees with what the node reads. n8n now counts RPA
  Control as in use on List Machines, as it did on Run Steps through RPA Control, RPA Queue on the work queue
  operations and List Review Items, and RPA Step Signing on Sign Steps when a Steps From value from Run Steps is left
  on the node.
- RPA Queue: a claim on a work queue (`/v1/queues/<queue>/next`) whose replica stopped leading during the claim's
  first try was answered with an empty list. It is answered `503 not_leader`, as a claim that waited is, so the client
  asks the replica that leads at once.
- `machines migrate` counted a Run Steps node without a **Runs On** value as one that connects to a Windows machine
  directly. The node's default is **A Browser**, and the command now reads it so.
- Audit events: a `policy.refuse` for an RPA Queue address that the instance policy does not list names the rule
  `services.queue`. It named `services.control`, or no rule.

- Two replicas of RPA Queue or RPA Control: a request from n8n that reaches the replica that does not lead is asked
  again on a new connection after a quarter of a second, up to 12 times, before the longer waits begin. It waited a
  second or more per try, so with two replicas behind one Service some Add Queue Items, Complete and List calls ended
  with `not_leader` after 15 seconds although a replica led the whole time, and the RPA Queue Trigger paused for up
  to a minute with items ready. The trigger no longer counts such an answer as a failure. The audit events the node
  sends through RPA Control follow the same rule.
- Windows package: a machine takes the next run of its pool about two seconds after the one before ended. The
  runner answered a run that arrived while it still closed the previous run's applications with `runner_busy`, and
  the machine then stayed reserved for the run's lease (60 seconds) with runs waiting for the pool. The runner now
  waits for its own close-down, up to 8 seconds, before it answers, a refused start no longer reserves the machine,
  and the node asks again on the same connection for up to 10 seconds. Machines need the Windows package of this
  release for it.

- RPA Queue and RPA Control: the second value of a client key (`control key rotate <id>`, the admin API, the
  console's **Add a second value**) ends when the key does, unless `--expires` gives it another end. It was made with
  no expiry, so a key with an end date had none once the old value was ended. A key whose value has expired is rotated
  only with an expiry given (`key_expired`, 409), and `control key list` shows such a key as `expired`.
- RPA Queue and RPA Control: `key create` and `key rotate` with an expiry the database's clock finds too early
  answer 400 with the words for a time in the past. They answered 500.

### Removed

- Windows: the direct unattended install (n8n connecting to a machine where nobody is signed in), the browser on an
  unattended Windows machine, `rpa enroll -KeepInbound`, and `runnerInnerPort`, `browserInnerPort` and
  `listenAddresses` in `install.json`. Unattended browser work runs in the browser service.
- Windows installer: the move of an installed machine from automatic sign-in to unattended, with its question and
  `-Unattended:$false` as its way back. An unattended machine is installed as one, with `-ControlUrl`.
- Windows: the MSI's properties `ENROLLMENT_TOKEN`, `BOTPASSWORD`, `PROXYUSER` and `PROXYPASSWORD`. A command line
  that carries one stops the install with 1603 before any file is read, and the log names the file property to use
  in its place.
- The error guidance for a Windows package too old for row targets and `readTable`. The node refuses a Windows package
  older than its own release as a whole.
- The `aws-ecs-browser` module's input `metrics_cidrs` and the browser task's metrics port. On ECS the browser
  service reports through the metric lines in its log stream, which CloudWatch reads.
- **Upgrading from 0.3.0 or earlier.** This release is installed new. The work queues an install made in RPA Control
  on 0.3.0, their items and the client keys for them are not carried over, and RPA Control and RPA Queue refuse a
  database of an earlier release: start each on an empty database.
- RPA Control's metric `rpa_control_queue_items` and the dashboard panel that read it. RPA Queue has the queue
  metrics.
- **What the setup command kept for earlier releases.** It compares the workflows the package ships with this
  version's templates only. A workflow of this version is handled as before. A workflow of another version, or one
  without the package's stamp, is updated only when you answer `y` at a terminal: the command says how it differs
  first, and without a terminal it keeps the workflow as it is. Gone with it: the record of what each earlier release
  shipped (a file of 915 KB in the package), finding and renaming the form, the workflows and the agent entry by their
  names up to 0.2.0, and the update of an import form made by 0.1.0 (such a form is one that differs from the
  template: make a new one with `--new-workflow`).
- **Approvals signed with a shared key (HMAC, from 0.2).** An approval is signed with a key pair and nothing else. A
  signature that is not a key-pair one is refused before anything runs (`script_untrusted`, `not_key_pair`), and no
  key, setting or date makes it run: approve such a bot again. Gone with it: the Key Type choice and the Signing Key
  field of RPA Step Signing, the Legacy HMAC Key of RPA Step Verification, `acceptHmacUntil` in the instance policy
  (it is refused as an unknown key), the last-day hint on runs, Check Only and Re-Sign for 0.2 rows, the `bot.sign`
  audit event, the question for a 0.2 key in `setup --replace-signing-key`, and the 0.2 half of the Re-sign approvals
  page of **RPA: Approve by email**. A saved RPA Step Signing credential that holds a shared key is refused with a
  message that says to make a key pair.
- The stricter n8n API key of the setup command needs no Data Table scopes: they were read only to check a 0.2 key
  against 0.2 approvals.
- **Versions 1 and 2 of the RPA node and version 1 of the RPA Queue Trigger.** Each node has one version (2.1 and 1.1)
  and one set of fields. Gone with them: Runs On starting at "Browser and desktop apps", Signature and Approved By on
  the main tab (they are under Settings), the RPA Redis slot while Share Login Breaker Across Workers is off, and the
  RPA Control credential on the work queue operations, List Review Items and the trigger. A workflow that holds a node
  of an earlier version is not carried over: add the node again.
- The login breaker no longer reads the state it kept under the key of 0.1.0.
- **Running bots on a Windows package of an earlier release.** The node needs the Windows package of its own release or
  a later one: 0.4.0 refuses every runner of 0.3.0 and older. It refuses an older runner before any step runs, on a
  direct connection and through RPA Control, with a message that names the version to install. Upgrade the Windows
  package together with the node. Gone with it: the separate refusals of a `readTable` step and of a row target on a 0.2
  machine, and the list of what a 0.2 machine cannot do on the Compatibility page.
- `deploy/scripts/configure-n8n.mjs`, the second script that set n8n up. The setup command makes the same RPA Browser
  credential. It does not import the example workflows: import the ones you want from the package's `templates/`
  folder.

## 0.3.0 (2026-12-05)

The node `n8n-nodes-rpa` 0.3.0, the images `ghcr.io/jb-n8n/rpa-browser:0.3.0` (Playwright 1.63.0) and, new,
`ghcr.io/jb-n8n/rpa-control:0.3.0`, and the Windows package: the GitHub Release `desktop-v0.3.0` with
`rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip`, `Get-Rpa.ps1` and, new, `rpa-windows-x64.msi`. 0.3 adds RPA
Control, the service your Windows machines dial out to, so that n8n runs desktop bots on machines it never connects
to; work queues in RPA Control, with the RPA Queue Trigger and a review state for items that failed after a write;
approvals signed with key pairs, given in one n8n project and run in another; an instance policy for the whole n8n;
audit events to your SIEM; desktop steps that read a whole grid or act on the row where a column holds a value; and
what it takes to run RPA Control on Kubernetes and Amazon ECS. Coming from 0.2.0, read
[Upgrading from 0.2.0](#upgrading-from-020) first.

- **The Windows package, its MSI and the programs and scripts in them are not code-signed.** Each zip and the
  MSI come with a SHA-256 file on the GitHub release, and every release file has a build attestation: check them as the
  [Windows guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md#12-download-and-check-by-hand)
  and the [fleet guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#1-the-install-command)
  show. Started by hand, the MSI shows as from an unknown publisher; a group policy that sets PowerShell's execution
  policy makes its install fail; AppLocker and App Control allow it by file hash or path, with new rules for each
  release ([Application control](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#8-application-control-and-checking-the-package)).
- **Tested on n8n 2.45.3**, the oldest n8n it supports, **and n8n 2.49.9**, n8n's stable release on 2026-12-02: on
  every pull request that changes what the check builds or runs, and every night, a job installs the package into that
  n8n, checks that it loaded the node and every credential, runs the setup command, imports the shipped workflows and
  runs the Hello world example. n8n's beta (2.50.5 that day) runs the same check and may fail: it is not supported
  yet. Supported: self-hosted n8n 2.45 or later in the 2.x line. n8n 3 is not supported ([Compatibility](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/compatibility.md)). The
  Windows package and the MSI are built, installed and driven in CI on GitHub's hosted `windows-latest` image (Windows
  build 10.0.26100).
- **Not in 0.3, or not yet:**
  - Citrix and other remote displays, Java apps and on-screen text recognition have no equivalent, and a bot runs on
    the desktop of a bot user of its own, not in a person's session
    ([Desktop support](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/desktop-support.md#not-supported)).
    The recorder is verified on WinForms and Win32 apps; the runner drives WPF and WebView2 apps with the gaps that
    page lists. Desktop steps have no loops, right-click, scroll, drag, hover or screenshot step, and drive one app per
    run.
  - Windows 10 and 11 have no unattended sign-in, and so no RPA Control: bots run there with automatic sign-in or with a
    person who signs the bot user in.
  - A run of Run Steps lasts at most 10 minutes, the wait for a free machine included, and no setting raises it. A work
    queue's lock (3,600 s), attempts (3) and retention (30 days) have no setting either.
  - The compose stack does not offer the console. The Amazon ECS module has no console settings (the Helm chart and
    the `k8s-browser` module have them) and cannot set `RPA_CONTROL_TLS_POST_QUANTUM=require` (the chart can).
  - RPA Control runs as one replica or two, and only one serves at a time: a second adds availability, not capacity.
    The chart brings no database: bring your own PostgreSQL.
  - A Windows machine on the 0.2 package does not connect through RPA Control; n8n keeps reaching it directly.
  - Signatures are not post-quantum: approvals are Ed25519, a machine's identity is ECDSA P-256
    ([Post-quantum cryptography](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#post-quantum-cryptography)).
  - The capacity page measured up to 8,000 simulated machines on one host, not real Windows machines on their own
    addresses.

### Added

#### RPA Control

- **RPA Control, the service your Windows machines dial out to.** Machines enroll in pools and keep one outbound
  `https://` connection to it, so a Windows machine needs no inbound port. n8n asks RPA Control for a free machine of a
  pool, or for one machine by name, and the run goes through it. The machines, n8n and RPA Control use one address,
  `https://host[:port]`, with a certificate both trust; RPA Control serves TLS itself (`RPA_CONTROL_TLS_CERT_FILE`,
  `RPA_CONTROL_TLS_KEY_FILE`) or sits behind a TLS proxy. Guides:
  [Desktop bots through RPA Control](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/rpa-control.md)
  (the compose stack, from nothing to a first run) and
  [RPA Control on Kubernetes and Amazon ECS](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/rpa-control-kubernetes.md);
  the protocol, `rpa-control/1`, is in the
  [protocol reference](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/rpa-control-protocol.md).
- **Enrollment tokens**: an admin makes a token for one pool, with 1 to 500 uses and a life of 1 to 168 hours (24 by
  default). A machine enrolls with it once, then proves itself with its own key, which the RPA Supervisor keeps in the
  Windows machine key store, not exportable. With `RPA_CONTROL_APPROVE_NEW_MACHINES=1` a new machine waits until an
  admin approves it. A machine name is taken once, without regard to ASCII case, and a machine key belongs to one name:
  it is refused under any other, and a revoked key is never accepted again. RPA Control reads at most 16 KiB of an
  enrollment request.
- **Revoke or release a machine**: `control revoke <name>` refuses it for good and keeps its name taken;
  `control release <name>` frees the name for a new install.
- **Client keys for n8n**: `control key create --pools <a,b>` (and `--queues <a,b>` for work queues) makes a key, shown
  once, bound to RPA Control's address and limited to those pools and queues; `control key create --audit` makes an
  audit key, which only posts the RPA node's audit events. `control key rotate <id>` adds a second value, so n8n moves
  to a new one with no downtime, and `control key revoke` ends a value or the key, and its connections at once. One
  client key holds at most 100 data channels, 100 waiting connects and 100 waiting queue claims at once. A header of
  the protocol given more than once is refused on every route: two `Authorization` headers are `401 unauthorized`,
  whichever comes first.
- **Its own PostgreSQL database**, with numbered migrations that `entrypoint.sh migrate` runs with the database's owner
  role, while RPA Control runs with a role of its own and refuses a schema older than its build, or a newer one unless
  `RPA_CONTROL_ALLOW_NEWER_SCHEMA` allows a rollback by one release
  ([Backup and restore](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/backup-and-restore.md)).
- **Two replicas with a leader**: one of two replicas on one database leads by a lease in the database, renewed every
  3 s and taken over 10 s after the last renewal. The other answers `503 not_leader` to everything but `/healthz` and
  `/metrics`, and passes admin requests and the console on to the leader. A leader that cannot renew for 7 s stops
  leading, so two never lead at once, and the machines find the new leader within seconds (`control.failover`).
- **A run goes on after a dropped connection**: a desktop run through RPA Control resumes its data channel after a
  dropped connection or the loss of the leading replica, within the run's lease (60 s by default), and no step runs
  twice. Otherwise a drop after the steps were sent ends the item with `outcomeUnknown`.
- **Which machine of a pool gets a run**: of the pool's free machines, the one whose last run ended longest ago, so a
  machine whose runs fail at once does not draw most of the runs while others are free. Runs that wait are served
  first come, first served.
- **Health, metrics and settings**: `GET /healthz` on both listeners, and Prometheus metrics at `/metrics` on the admin
  listener (`127.0.0.1:8081` unless `RPA_CONTROL_ADMIN_LISTEN` says otherwise). Settings are `RPA_CONTROL_*`
  environment variables; every secret comes from a file (`…_FILE`), and a secret given as a value is refused at start.
  The health check has a database connection of its own, so `/healthz` keeps answering while the pool is busy: a
  replica opens `RPA_CONTROL_DATABASE_POOL_MAX` (10) connections and two more, for its lease and for the health check.
  The compose stack, the chart and the ECS module give RPA Control 1 GiB of memory, which holds every connection the
  service listener allows by default (`RPA_CONTROL_SERVICE_MAX_CONNECTIONS`, 8,192).
- **Room for runs and health checks on a full service**: machines hold at most three quarters of the service
  listener's connections (6,144 of the default 8,192); the next machine is refused `429 too_many_connections` with
  `Retry-After` and connects when one leaves. The last 64 connections are kept for short requests, so `/healthz`, adds
  and completes are answered and the health checks of the chart, the load balancer and compose pass on a busy service;
  meanwhile a new upgrade is refused `429`, and a work queue claim that finds no item is answered `429 rate_limited`
  at once instead of waiting. For a larger fleet, raise `RPA_CONTROL_SERVICE_MAX_CONNECTIONS`: the larger of machines
  / 0.75 and machines + 2 × runs at once + connects and claims waiting + 64.
- **The admin commands**: `control` in the image and `npx n8n-nodes-rpa control …` from another computer: `token`,
  `token list`, `token revoke`, `machines`, `approve`, `release`, `revoke`, `key create`, `key list`, `key rotate`,
  `key revoke`, `queue create`, `item resolve` and `audit`, each with `--json`. They read the break-glass admin key
  from a file (`RPA_CONTROL_ADMIN_KEY_FILE`, its expiry in `RPA_CONTROL_ADMIN_KEY_EXPIRES`), never from the command
  line. `token list` shows every token that can still be used and says how many ended ones it leaves out, and
  `machines` ends with whether new machines wait for approval.
- **Measured under load**: one RPA Control of two replicas held 1,000 simulated machines and 100 runs at once on a
  4-CPU, 16 GB host, at about 70 KiB of memory per connected machine. After the leader was killed, the other replica
  led after 9.2 s, every machine was back within 14.1 s, and all 100 runs in flight finished with every step done
  once. The same test held 6,000 machines within half of the 1 GiB memory limit, and 8,000 with the connection limit
  raised. Measured runs, not a bound ([Capacity](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/capacity.md)).

#### Desktop runs through RPA Control

- **Run Steps runs desktop steps through RPA Control**: **Desktop Connection** → **Through RPA Control**, then
  **Machine or Pool** (**A Pool** with **Pool Name**, or **One Machine** with **Machine Name**, typed in, never an
  expression) and **Wait for a Free Machine (Seconds)** (300 by default, at most 3,600). The new **RPA Control**
  credential holds the address, the client key and an optional CA certificate, and sends the key only to the address it
  is bound to. With no free machine in time the item fails `busy` (`no_free_machine`), naming the pool or machine; a
  data item says which `machine` ran it. **Direct**, with the RPA Desktop Runner credential, stays the default.
- **List Machines**, a new operation: one item per machine of the client key's pools, with its name, pool, status,
  whether it is online and busy, its version, when it was last seen and its runner policy's hash.
- **`npx n8n-nodes-rpa setup --control <url> --control-key-file <file>`** makes the RPA Control credential and tests it
  (`--control-ca-file` for a certificate from your own CA).
- **The import form passes RPA Control on**: with `setup --control … --control-pool <pool>`, or RPA Control picked in
  Import Steps' new slot "RPA Control (only passed on to the workflow file)" and the pool typed in **Options → Pool
  Name for the Workflow File**, the workflow the form hands over runs each desktop bot Through RPA Control on a free
  machine of that pool, with no RPA Desktop Runner; without a pool, Pool Name is left to fill in. Import Steps never
  reads that credential. The setup command fills the slot and the pool only where they are empty, and its closing
  lines say how the handed-over bots run
  ([The setup command](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md#the-setup-command)).
- **`npx n8n-nodes-rpa machines migrate`** finds every Run Steps node that reaches a machine directly and, with
  `--apply`, switches it to the same machine through RPA Control. You name each runner credential's machine with
  `--machine "<credential>=<machine>"`; the command checks the name against the machines RPA Control lists, never
  guesses one, switches a workflow whole or not at all, and only reads without `--apply`. With several RPA Control
  credentials in a project, `--control-credential` names one
  ([Moving from a direct runner](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operations.md#moving-from-a-direct-runner)).
- **The node waits while the replicas change over**: List Machines, the credential's test and a run's channel ask
  again when the replica that answered does not lead.

#### Work queues

- **Work queues in RPA Control**: named lists of items, each with a payload, that bots work one at a time, each item
  under a lock that runs out. `control queue create <name>` makes a queue, and a client key reaches only the queues it
  names. An item is tried at most 3 times, a lock lasts at most 3,600 s, and done and failed items are deleted after 30
  days. A payload or a result holds at most 256 KiB, an error text is cut at 8,192 characters, and no log line, metric
  or audit event holds any of them. RPA Control reads and works two adds at a time, at most one of each client key,
  while the others wait with their body unread. The guide
  [Many items and long work](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/long-work.md) says when to
  use a plain loop, One Session for All Items or a queue, and what each does when an item fails.
- **Six queue operations** on the RPA node, with the RPA Control credential and no browser: **Add Queue Items** (one per
  input item, sent 100 at a time; an item whose **Reference** the queue holds already is not added again and comes out
  with `added: false`; **Priority** 0 to 100, **Defer Until** up to 30 days ahead), **Get Next Queue Item** (up to 50 at
  once), **Complete Queue Item** (**Done**, **Business Failure** or **System Failure**), **Extend Queue Item Lock**,
  **Defer Queue Item** (the attempt is given back) and **List Review Items**. **Lock Time (Seconds)** is 30 to 3,600,
  900 by default. An add or a defer whose answer was lost, and a complete or an extend after 3 tries, fail
  `outcome_unknown`; a complete or an extend answered with a server error, as during a database restart, is sent again
  for up to 15 seconds; an item RPA Control no longer holds for the workflow fails `lock_lost`, and a complete sent
  again that is answered so fails `outcome_unknown`, because its first send may have recorded the outcome
  ([Work queues](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operations.md#work-queues)).
- **The RPA Queue Trigger**, a new trigger node: it starts the workflow once for each item of a queue, with **Items at
  Once** (1 to 100, 1 by default) at the same time, and waits for items by asking RPA Control, each request waiting up
  to 25 s. It runs on n8n's main process. A test run in the editor shows the next item without claiming it. One client
  key serves about 100 published triggers.
- **A review state for items that failed after a write**: a System Failure with **A Write May Have Gone Out** on puts
  the item in `review`, and so does a lock that runs out before a result; RPA Control never tries such an item again by
  itself. The switch is on unless the incoming item is a Run Steps error item with `details.nothingWritten: true`,
  which Run Steps sets only when it knows nothing was written (a refusal before the run, or a failure before any write
  left). Any other System Failure goes back to the queue while it has attempts left.
- **Deciding an item in review**: on the console's **Queues** page (**Resolve**, the `admin` role only), with
  `control item resolve <id> --to new|done|failed`, or through the admin API, each recorded as `queue.item.resolve`.
  `new` runs the item again, so a write that went out may be made twice. **List Review Items** lists the oldest 100
  items in review of the client key's queues, never a payload, a result or an error text.
- **Review alerts**: the 5-minute check of **RPA: Operations** mails each item that goes to review once, with its queue,
  id, reference, attempt and reason and the two ways to decide it, and RPA Control writes the audit event
  `queue.item.review` with `alert: true`. RPA Control also records `queue.item.failed` and `queue.peek`, and counts
  items by queue and status in `rpa_control_queue_items`.
- **Measured under load and failure**: on one GitHub-hosted runner, RPA Control took 3,026 items a second in adds of
  100, 50 claimers drained 715 items a second, and a claim took 17 ms at the median with a million items waiting. A
  restarted PostgreSQL lost no item; after the leader was killed the other replica led after 8.7 s, and all 30,000
  items in flight ended done, none lost and none handed out twice. Measured runs, not a bound; the page says
  what the test does not cover and what to watch
  ([Capacity](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/capacity.md#work-queues)). The workflow `queue-load` (repository only)
  runs the test weekly and on demand.
- **Workflow patterns** `queue-add-items` (adds one item per row of a table, with the row's reference) and
  `queue-work-items` (the RPA Queue Trigger, Run Steps through RPA Control, and Complete Queue Item for every item) for
  `workflow new`. In `queue-work-items`, a run refused for lack of capacity (`busy` with nothing written: every machine
  of the pool, the runner or the Site Login account in use) defers the item for a minute and gives its attempt back,
  so a full pool does not fail items after three tries
  ([A run refused for lack of capacity](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/long-work.md#a-run-refused-for-lack-of-capacity)).
- **Workflow pattern `desktop-bot-with-repair`**: a Windows desktop bot that repairs itself with AI, with approval by
  email and the guard that keeps repair off while a repaired version waits, so no second approval email goes out. A run
  whose repair stopped before a step that writes ends as failed, with a message that the work was not done and what
  happens next (before, such a run ended green). `AGENTS.md` tells coding agents to branch on the bot's outcome (done,
  stopped and waiting for an approval, failed), to never answer that the work is being done or is done before the
  outcome is known, and to put work that must not be lost in a work queue. In both repair patterns, a run that fails
  while a repaired version waits for approval says which version waits, right after the outcome and before the step's
  error. Under the instance policy's `signing.required` a desktop bot does not repair itself, and the pattern says so.
- **UiPath imports bring queue activities over**: Add Queue Item and Bulk Add Queue Items become Add Queue Items, Get
  Transaction Item Get Next Queue Item, Set Transaction Status Complete Queue Item, Postpone Transaction Item Defer
  Queue Item. A status set by an expression becomes a System Failure with A Write May Have Gone Out on; activities
  with no equivalent are reported, not guessed
  ([From UiPath](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/move-a-bot.md#from-uipath)).

#### The admin console

- **A web console for administrators**, at `/console` on RPA Control's admin listener, with single sign-on through
  your identity provider (OpenID Connect, the authorization code flow with PKCE): RPA Control has no users or
  passwords of its own. Its pages are **Machines**, **Enrollment tokens**, **Client keys**, **Queues** and
  **Sessions**. The provider gives each person a role: `viewer` sees every page and changes nothing, `operator` also
  approves and releases machines, `admin` also revokes machines, makes and ends enrollment tokens and client keys, adds
  and ends a key's values, resolves work queue items in review and ends a person's sessions. **Queues** shows each
  queue's items by status and how long its oldest ready item has waited, and its items in review, never a payload, a
  result, an error text or a lock token
  ([The RPA Control console](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/rpa-control-console.md)).
- **It is off until you set** `RPA_CONTROL_OIDC_ISSUER`, `RPA_CONTROL_OIDC_CLIENT_ID`,
  `RPA_CONTROL_OIDC_CLIENT_SECRET_FILE` and `RPA_CONTROL_CONSOLE_URL` (`control.console` on the Helm chart and in the
  `k8s-browser` module); `RPA_CONTROL_OIDC_ROLES_CLAIM` and `RPA_CONTROL_OIDC_ROLE_MAP` map the provider's claims to
  roles. A session ends after 30 minutes without a request or 8 hours after sign-in. A new token or key is shown once,
  on the page that made it, and sending the same form again makes nothing. Sign-in, a refused sign-in, sign-out, a
  refused request and ended sessions are audit events, and each action through the console names the person
  (`via: "console"`).

#### Deploying RPA Control

- **The Helm chart installs RPA Control** beside the browser service: `control.enabled` in `deploy/helm/rpa-browser`
  (off by default) adds one replica, or two with `control.replicas: 2` and `networkPolicy.enabled`, with Services,
  NetworkPolicies, the migration Job, a PodDisruptionBudget, an optional Ingress and ServiceMonitor. TLS ends in the
  pod (`control.tls.mode: pod`) or at your ingress (`proxy`). Every secret comes from a Secret of yours, as a file.
- **Terraform**: the `k8s-browser` module takes `control`, and the new `aws-ecs-control` module runs RPA Control on
  Amazon ECS (Fargate) as one task or two, behind a network or an application load balancer, with a database of yours
  or an RDS PostgreSQL it creates, whose storage grows up to `rds.max_allocated_storage` (100 GiB; 0 turns that off).
  Its load balancer replaces a task only after `/healthz` has failed for a minute, so a short database failover does
  not replace the tasks. Every secret is a Secrets Manager ARN, and the admin listener is never behind the load
  balancer
  ([module README](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/deploy/terraform/modules/aws-ecs-control/README.md)).
- **On ECS the migration is a one-off task of its own** (`<name>-migrate`), the only task whose execution role reads the
  database owner's secret: the service's tasks run as the runtime role and never name it. With `migrate_on_apply`
  (the default), `terraform apply` runs it before the service takes a new image, which needs the AWS CLI where
  Terraform runs; with `false`, run the module's `migrate_command` output yourself.
- **Upgrade and roll back**: the migration runs before the new version starts; with two replicas the pods or tasks are
  replaced one at a time while the other leads. Migrations only add, so the previous release runs again with
  `control.database.allowNewerSchema: true`.
- **The compose stack's `desktop` profile**: `docker compose --profile desktop up --build -d` adds RPA Control and its
  PostgreSQL, published on port 443 (`RPA_CONTROL_PORT`) for the name in `RPA_CONTROL_HOST`, with its secret files in
  `control-secrets/`.

#### Windows machines

- **Install a machine that dials out**: `Get-Rpa.ps1` or `Install-Rpa.ps1` with `-ControlUrl <https address>` and
  `-EnrollmentTokenFile <file>` (or `-EnrollmentToken` as a SecureString) installs RPA unattended, without the browser
  and with no inbound firewall rule, and enrolls the machine (`-Name` for another name than the computer's). It checks
  that it reaches RPA Control before it changes anything.
- **`rpa enroll -ControlUrl <url>`** switches a machine installed with `-Unattended` to dial out: it reads the token
  from the input, removes the inbound firewall rules and restarts the RPA Supervisor, which then listens on 127.0.0.1
  only (`-KeepInbound` keeps both). `rpa status` shows the RPA Control address, the machine id, the route and how
  RPA Control's certificate is checked.
- **The MSI for fleet installs**, `rpa-windows-x64.msi`: `msiexec /i rpa-windows-x64.msi /qn CONTROL_URL=…
  ENROLLMENT_TOKEN=…` installs RPA unattended and enrolls the machine with no question asked, for a management tool or
  a script that runs as SYSTEM. Its properties are `CONTROL_URL`, `ENROLLMENT_TOKEN`, `MACHINENAME`, `BOTUSER`,
  `BOTPASSWORD`, `CONTROL_CA`, `PROXY`, `PROXYUSER` and `PROXYPASSWORD` (`SIGNINMODE` and `WITHBROWSER` take only their
  defaults). Windows Installer writes `**********` in place of the secrets in its logs; the `msiexec` command line
  itself still holds them. A failed first install leaves nothing on the machine (RPA Control may need
  `control release <name>`), a failed upgrade puts the earlier version back, and an older MSI is refused
  ([Installing RPA on many Windows machines](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md)).
- **An outbound proxy**: `-Proxy <address or PAC URL>` on the installers, `rpa enroll` and `rpa set-route` (`PROXY` on
  the MSI), else the machine's WinHTTP proxy, else directly. `rpa enroll` and `rpa set-route` also take the proxy from
  a file (`-ProxyFile <file>`, in a folder only administrators can change) and refuse a `-Proxy` URL with a query: a
  PAC URL's query can hold a key, and what follows `-Proxy` there is on a command line that process auditing records.
  The proxy's user name and password come from a file (`-ProxyCredentialFile`) or a prompt (`-ProxyCredential`), never
  inside `-Proxy`, and the machine keeps them encrypted for itself. Without them, a proxy that asks gets the machine's
  account; a proxy named by a PAC file fetched over `http://` gets nothing. `rpa status` and the RPA Supervisor's log
  show the route
  ([Windows machines behind a proxy](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-proxy.md)).
- **A pinned CA**: with `-ControlCa <file>` (`CONTROL_CA`, a full path), a root CA in PEM or DER, the machine accepts
  only an RPA Control certificate that chains to that CA, so a proxy that inspects TLS is refused. Without it, the
  Windows trust store decides. With your own certificate authority, the
  [RPA Control install page](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/rpa-control.md#8-install-the-windows-machine)
  and the desktop bot guide install this way: your authority is pinned for RPA only and is not added to Windows'
  trusted root certificates. The installer checks the name and the certificate itself before its first step.
- **`control machines`** prints a header line, `NAME  POOL  STATUS  CONNECTION  LAST SEEN`, above the machines.
- **The files the installers read**, the enrollment token file, the CA and the proxy credential file, must be on a
  local drive in a folder only administrators can change: one that another user could change or replace is refused
  before it is read, and nothing changes. This holds for `Get-Rpa.ps1`, `Install-Rpa.ps1`, `rpa enroll`,
  `rpa set-route` and the MSI.
- **`rpa set-route`** changes an enrolled machine's proxy, proxy credentials or pinned CA with no token and without
  enrolling again: the machine keeps its key, name and id. RPA Control must answer by the new route first, else nothing
  changes; then the RPA Supervisor restarts on it. The proxy given replaces the one kept. A pinned CA is never dropped:
  on a machine that pins one, give `-ControlCa` again (the same file, or another to replace it), or the command refuses
  and changes nothing.
- **Antivirus and endpoint detection**, in the fleet guide: RPA needs no exclusion from scanning; an install and a run
  on Windows Server 2022 with Microsoft Defender Antivirus as shipped gave no detection; and the list of what RPA does
  that an endpoint detection product may ask about
  ([Application control and checking the package](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#8-application-control-and-checking-the-package)).
- **Domain bot users**: `-User 'DOMAIN\name'` (`BOTUSER` on the MSI) runs the bots as an existing domain user. The
  install creates or changes no domain account and grants only what the bots need (Remote Desktop Users, the data
  folder, the tasks), and the uninstall takes back what it granted
  ([Domain bot users](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-domain.md)).
- **`rpa set-password`** stores the bot user's new password after your directory changed it: it reads the password
  from the input, has Windows check it once, and stores nothing Windows refused. A scheduled job can pipe it in from
  your vault through `cmd`, as the domain guide shows.
- **`rpa diag [<folder or .zip file>]`** writes one zip for support: the logs, the install, connection and policy
  files, the service, tasks, versions, sessions and proxy settings, with tokens, passwords and keys taken out.
- **The logs rotate**: `runner.log`, `supervisor\supervisor.log`, `start-runner.log`, `start-browser.log` and
  `install.log` move aside at 50 MiB, and the output logs at each start; two older files are kept (`.1.log`, `.2.log`).
- **The installers keep their secrets out of PowerShell's logs**: the enrollment token, the bot user's password and the
  proxy's address, user name and password are not in module or script block logging or transcription, with the
  logging policies of Windows PowerShell and PowerShell 7 on, for the script install and the MSI.
- **Upgrade and uninstall through RPA Control**: an upgrade with `Get-Rpa.ps1` or the MSI keeps the enrollment, the
  machine key, the bot user and the route. An uninstall stops the machine connecting and keeps
  `C:\ProgramData\RPA Runner` and the machine key, unused. After `msiexec /x`, installing again under the same name
  takes `control release <name>`, a new token and `BOTPASSWORD`: the uninstall removed the stored password.

#### Desktop steps

- **`readTable`** returns every row of a grid, a table or a list in details view, in Data `tables.<as>` (`columns`,
  `rows`, `rowCount`). The runner scrolls a list that shows only part of its rows, such as a virtualizing WPF
  `DataGrid`, reads each row by its place, and puts the scroll position back; it sends no input. `maxRows` is 1 to
  10,000 (5,000 by default); more rows, more than 200 columns or more than 8 MiB of cell text fail the step with a
  `limit:` sentence. Cells of password and credential-like fields or columns come back empty, and `hiddenColumns` names
  those columns. A UiPath Extract Table Data on one desktop table, grid or list is imported as a `readTable` step
  ([Steps](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/steps.md#desktop-steps)).
- **Row targets**: in a grid, a table or a list in details view, the target of `click`, `doubleClick`, `fill`, `check`
  or `read` may name its row by one column's value, `{ "row": { "column", "equals", "cell"? } }`. The runner reads the
  list whole (at most 5,000 rows) and acts on the one row whose cell holds exactly `equals`: no row fails `not_found`,
  several fail `incomplete` with their count and act on none, and a password or credential-like column fails
  `policy_violation` before any row is read. `equals` may be a `{{var.name}}`, whose value is in no message and no
  log. The review page, the step editor and the approval emails name the grid, the column, the value or variable and
  the cell of such a step; a secret variable's value, and a value in a credential-like column, read "a secret value".
  AI repair never changes a row step
  ([Rows and grids](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/desktop-support.md#rows-and-grids)).
- **Both need the Windows package 0.3.0.** On an older runner a step set with a `readTable` step or a row target fails
  `runner_unavailable` before the run starts, so no step of it runs: "these steps hold a readTable step, which needs the
  Windows package 0.3.0 or later on the runner's machine" (or "a row target"); through RPA Control the message names
  the machine RPA Control gave the run. The 0.3 runner refuses a condition key it
  does not know as `invalid params` (`target.path[i] has the unknown key "…"`), where a 0.2 runner ignored it.
- **One Session for All Items** on Run Steps, for desktop steps: every input item runs in one session on one machine,
  with one sign-in and one start of the app, then the steps once per item with that item's **Options → Variables**.
  Everything else must be the same for every item, or nothing runs. The session stops at the first failed item; the
  items after it fail with the new code `not_started` and `details.nothingWritten: true`, so they can run again. One
  limit of at most 10 minutes covers the session. Not with AI Repair or `expectFile`
  ([One Session for All Items](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/desktop-bot.md#one-session-for-all-items)).
- **Failure evidence**: a failed desktop step returns, with the failed item, a picture of the app's windows
  (`screenshot`, at most 1,280 pixels on its longer side) and the list of its controls as text (`controls`), with the
  masking of AI repair's screenshots: black boxes over password and credential-like fields, the controls the run typed
  into and every value it masks; without them all covered, the list only. The first 10 failed items of a node run
  carry it, when n8n keeps the failed item (On Error set to continue). Everything else the app shows is visible to
  whoever can read the execution; the instance policy's `desktop.evidence: "off"` turns it off
  ([Failure evidence](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/errors.md#failure-evidence-of-a-desktop-run)).
- **WPF and WebView2 apps are tested** beside WinForms and Win32: CI drives a WPF and a WebView2 sample app through the
  runner and pins which controls work. The gaps, as
  [Desktop support](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/desktop-support.md) states them:
  a plain locator in a WPF `DataGrid` or a web table finds only the rows in view (`readTable` and row targets reach the
  others); a WPF grid cell cannot be read by its own text; text on a web page without an id is found only by a text
  the bot knows; and the first step in a WebView2 window needs a long timeout (60 s) while the page's tree is built.

#### Approvals signed with key pairs

- **Key-pair approvals**: Sign Steps signs with an Ed25519 private key in **RPA Step Signing** (new **Key Type**:
  **Ed25519** or **HMAC (0.2)**), and Run Steps checks with the public keys of the new **RPA Step Verification**
  credential and n8n's instance id, so the workflows that run bots hold no key that can approve. An approval names the
  steps, their name, version and start site, the RPA Site Login, the n8n instance, the approver, when it was approved
  and when it ends (3,660 days, or the instance policy's `maxApprovalDays`), and the approver's choice of **AI Repair**
  and **Pictures**. A refusal is `script_untrusted` with its reason (`key_untrusted`, `statement_expired`,
  `version_revoked`, …). **Revoked Versions** on RPA Step Verification stops the versions of a bot below the one it
  names. Its **Legacy HMAC Key** holds a 0.2 key so that 0.2 approvals keep running; while it is filled, whoever can use
  the credential can also approve in the 0.2 format
  ([Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#signing-and-approval)).
- **`npx n8n-nodes-rpa keys`**: `keys rotate --out <file>` makes a new key pair into a file only you can read;
  `keys trust`, `keys retire` and `keys revoke <fingerprint>` change the instance policy's trusted keys, and never
  remove the last one. No command prints a private key. To rotate: put the new private key in RPA Step Signing and its
  public key in RPA Step Verification, trust it, approve the bots again, then retire the old key, or revoke it at once
  if it leaked.
- **Re-sign approvals**, a page of **RPA: Approve by email**: it lists the active approvals made with the 0.2 HMAC key,
  and those made on another n8n instance with the same key pair, and once a person confirms, signs them again with the
  key pair: the same steps, version and approver. A 0.2 one gets AI Repair allowed and Pictures not; one from another
  instance keeps its choices. Each is an audit event (`bot.sign`, `bot.rebind`)
  ([Re-sign approvals](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/templates.md#re-sign-approvals)).
- **RPA: Approved steps**, a new shipped workflow and the one way a bot reads what was approved. The workflow the import
  form hands over, the scheduled bot example, RPA: Coding agent access, RPA: One-time sign-in code and the workflow
  patterns call it instead of reading `playwright_steps` themselves (**Import Steps → Options → Approved Steps
  Workflow** picks it). So the approvals and the signing key can stay in one n8n project while the bots run in
  another, which you let in by each workflow's id. The setup command makes it, publishes it and picks it
  ([RPA: Approved steps](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/templates.md#rpa-approved-steps)).
- **`npx n8n-nodes-rpa check layout`** reads n8n through its public API and says whether the people who edit bots can
  approve them and whether each bot can get its approved steps, one sentence per finding with the one thing to do. It
  changes nothing and prints no secret. `--fix` lists its changes, asks once (type `CHANGE`), then puts RPA Step
  Verification in place of RPA Step Signing on Run Steps nodes and lets in each workflow that calls RPA: Approved steps
  ([Check your layout](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#check-your-layout)).
- **`npx n8n-nodes-rpa setup --profile enterprise`** sets up that layout on a new n8n with an API key: the projects
  **RPA approvals** (the import form, RPA Step Signing, RPA: Approved steps) and **RPA bots** (the other credentials,
  with Require Instance Policy on for the secret ones, and the agent entry), lets the agent entry read approved steps,
  writes an instance policy that trusts this run's key and requires approvals (`signing.required`) to
  `RPA_POLICY_FILE` when no file is there, and ends with what is left for you to do, **RPA: Operations** in each
  project among it.
- **The step editor**: the review page and the change page of the import form link each step list to a page where the
  reviewer corrects, removes or moves steps and sees at once whether they are valid. It is a static page that holds no
  data, credential or key and signs nothing; the steps travel in the link's fragment. Edited steps come back only as a
  new import: **Edited steps (JSON)** on the review page checks and tries them again, then shows the review page for
  them; checking them signs nothing. A check that Sign Steps refuses ends on the page **Not checked**, which says why
  and that nothing was signed.

#### Instance policy

- **An instance policy** for the whole n8n (`RPA_POLICY_FILE` or `RPA_POLICY`, on every n8n process), which workflow
  editors cannot change and which only makes the node stricter: `signing.trustedKeys` (only approvals signed with these
  keys run), `signing.required` (nothing that no approval covers may write: Run Steps with Require Signed Steps off or
  Allow Unsigned Writes on, and Fill and Submit Form, are refused, and no AI repair starts in a desktop app),
  `services.browser` and `services.control` (the only browser services and RPA Control addresses the node may use;
  Local Browser is then refused), `desktop.direct: false` (no direct desktop runners), `desktop.evidence: "off"` (no
  failure evidence), `acceptHmacUntil` and `maxApprovalDays` (end 0.2 approvals, or key-pair approvals, sooner), `audit`
  and `ai`. A policy that is not valid stops every RPA operation on that process with `policy_invalid`, saying what is
  wrong and where; a key this version does not know makes it invalid
  ([Instance policy](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/instance-policy.md)).
- **Require Instance Policy** on the RPA Site Login and RPA Secret Variables credentials (off by default): turned on,
  the credential refuses to be used on an n8n process without a valid policy. The browser service
  (`BROWSER_GATE_REQUIRE_POLICY=1`, `requirePolicy` on the chart, `require_policy` in the browser modules) and RPA
  Control (`RPA_CONTROL_REQUIRE_POLICY=1`) can refuse a caller that sends no policy hash. Run Steps' items carry the
  policy's hash (`policyHash`).

#### Audit events to your SIEM

- **RPA Control sends audit events** to an `https://` address of yours (`RPA_CONTROL_AUDIT_URL`, `control.audit.url`
  on the chart, `audit_url` in the ECS module): machines enrolled, approved, released and revoked, a cloned machine
  refused (`machine.duplicate`), tokens and client keys made, rotated and ended, each use of the admin key, machines
  connecting and leaving, two events per run, work queue items that fail, go to review or are resolved, console
  sign-ins and takeovers. Each delivery is JSON lines signed with an HMAC key of yours (`X-RPA-Signature`), at least
  once and in order per source; an event is written in the same transaction as the change and retried for up to 7 days
  ([Audit events](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/audit-events.md)). With no address
  set, the events stay in the database as the record, and `rpa_control_audit_outbox_pending` and
  `rpa_control_audit_outbox_lag_seconds` are 0.
- **The RPA node sends its own audit events** to the receiver in the instance policy's `audit.url`, signed the same way
  (`audit.hmacKeyFile`), or through RPA Control (below): approvals, rejections and re-signings, imports, runs, the
  quick operations' items and refusals by the policy; the `keys` commands send theirs too. With `audit.required`
  (`approvals`, `runs` or `all`), an approval or a run does not happen unless its event was accepted within 5 s.
- **The node's events through RPA Control, with an audit key**: with `audit.clientKeyFile` in place of
  `audit.hmacKeyFile`, the node posts its events to RPA Control (`POST /v1/audit`), which stores them and delivers them
  with its own. An audit key (`control key create --audit`, or **Audit key** on the console) posts audit events and
  nothing else, and a key for pools or queues is refused there. While 100,000 events of one key wait for delivery,
  RPA Control refuses its next request with `429`, and the node keeps the events in memory and tries again
  ([Through RPA Control](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/audit-events.md#through-rpa-control)).
- **An Authorization value for the collector**: RPA Control sends the value in `RPA_CONTROL_AUDIT_AUTHORIZATION_FILE`
  as the `Authorization` header of each delivery (`control.audit.authorizationSecret` on the chart,
  `audit_authorization_secret_arn` in the ECS module).

#### Post-quantum key exchange

- **Hybrid ML-KEM key exchange where both ends have it**: a TLS 1.3 key exchange that combines ML-KEM with a classical
  one, whose keys stay secret as long as either holds. RPA Control offers `X25519MLKEM768` first, and so does n8n on
  Node.js 22.20 or later (24.5 or later on Node.js 24). `RPA_CONTROL_TLS_POST_QUANTUM` is `prefer` (the default: a
  client without a hybrid group gets a classical one) or `require` (the service listener accepts only TLS 1.3 with
  `X25519MLKEM768`, `SecP256r1MLKEM768` or `SecP384r1MLKEM1024` and refuses every other client; it needs RPA Control to
  serve TLS itself). The chart's `control.tls.postQuantum` sets it. With `require`, the kubelet's HTTPS request may
  offer no hybrid group, so the probes run `node /opt/rpa-control/healthcheck.mjs --admin-listener` instead, which asks
  the same `/healthz` on the admin listener, over plain HTTP on the container's loopback: the probe makes no TLS
  connection and turns off no certificate check. Signatures are not post-quantum in this version
  ([Post-quantum cryptography](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#post-quantum-cryptography)).
- **The RPA Control credential's test names the key exchange** of the connection that carried the client key:
  `Key exchange: X25519MLKEM768 (post-quantum).` or `Key exchange: X25519 (not post-quantum).`; on Node.js 22, which
  names classical groups only, `Key exchange: not named by this Node.js version (…)`.
- **The `aws-ecs-control` module**: with an application load balancer, `load_balancer.ssl_policy` defaults to
  `ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09` (TLS 1.3 and 1.2, the hybrid groups on TLS 1.3). With `rds`, the
  database is PostgreSQL 18 by default (`rds.engine_version`), with a parameter group whose `ssl_groups` puts
  `X25519MLKEM768` first; with `"16"` or `"17"` the module makes no parameter group and that link stays classical
  ([module README](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/deploy/terraform/modules/aws-ecs-control/README.md#post-quantum-key-exchange)).
- **Windows machines** use Windows' own TLS, which has the hybrid groups on Windows 11 24H2 or later and Windows Server
  2025, off by default. The fleet guide says how to turn them on with the **ECC Curve Order** group policy; the
  installer, the MSI and `rpa set-route` never change it. `rpa status` says
  `Post-quantum key exchange (Windows TLS): on (x25519_mlkem768 first)` or `off, or this Windows build does not have it`
  ([Post-quantum key exchange](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows-fleet.md#post-quantum-key-exchange)).

#### AI data

- **[What the node sends to an AI model](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/ai-data.md)**,
  a page for security and privacy reviewers: every action that calls a chat model, what each call holds, what is never
  sent, which setting wins, and what is recorded. Only AI repair (in Run Steps and in Import Steps' test run) and a
  browser first run with empty steps call a model.
- **The instance policy's `ai`**: `"off"` (no AI repair for any bot on the instance; the steps still run, and a first
  run with empty steps is refused), `"text"` (desktop repair from the text view only, never a screenshot) or `"on"`
  (the default). A run takes the strictest of the policy, the node and the approval.
- **More is masked in what a model is sent**: a secret the run knows shows as `[secret]` in the Goal and the other task
  fields too, and an address in an error the model reads is cut to its origin and path.
- **A desktop repair says where it stopped**: the Repaired Steps item carries `stopReason`, `stoppedAtStep` and
  `stopLine`, and the approval email says where the repair stopped.

#### Setup, operations and compatibility

- **Setup brings the shipped workflows up to date**: each one carries a version stamp, and after an upgrade
  `npx n8n-nodes-rpa setup` updates every shipped workflow your project has, keeping its name, id, settings and
  credentials, and makes RPA: Approved steps when the project has none. A copy nobody changed is updated without a
  question; for a changed copy it names the nodes that differ and asks first, and without a terminal it keeps it
  ([Upgrade the node](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md#upgrade-the-node)).
- **RPA: Operations**, a new shipped workflow, set up with `npx n8n-nodes-rpa setup --alerts <address>`, which uses
  the SMTP account of RPA: Approve by email: a daily clean-up of the two Data Tables (run rows older than
  `retentionDays`, 90 by default, and rejected or superseded step rows below a name's highest approved version, never
  an `active`, `pending`, `failed` or `expired` row); a check every 5 minutes that mails when a machine is offline for
  over 5 minutes, runs an older version, waits for approval or holds another runner policy than its pool, when a bot's
  active version is below its highest approved one, and when a work queue item goes to review; and a mail when a bot
  workflow fails (its error code, never its message) once it is that workflow's Error Workflow
  ([RPA: Operations](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/templates.md#rpa-operations)).
- **RPA: Coding agent access's `doctor` reports the RPA node's version**, so a coding agent runs the `n8n-nodes-rpa`
  command at that version, and the id of RPA: Approved steps, which `workflow new` tells an agent to use: the n8n MCP's
  workflow search may not list it.
- **The RPA Site Login's Username, Password and TOTP Secret can come from n8n's external secrets**
  (`{{ $secrets.<store>.<name> }}`). It needs n8n's External Secrets (Enterprise plan); n8n's Engine v2 does not
  support it yet, and it was not tried against a licensed n8n with a real store
  ([Secrets from an external secrets store](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#secrets-from-an-external-secrets-store)).
- **RPA Redis through Redis Sentinel**: **Connection Type** → **Redis Sentinel**. A master is used only when more than
  half of the listed sentinels name it, and writes wait for a replica unless **Allow Writes Without a Replica** is on
  ([Redis Sentinel](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md#redis-sentinel)).
- **A 0.3 node runs bots on 0.3 and 0.2 Windows machines**: a runner older than 0.2.0, one that reports no version, or
  one of another protocol is refused with `runner_unavailable` before any step runs, saying which side to upgrade
  ([Compatibility](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/compatibility.md)).
- **New pages**: [Threat model](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/threat-model.md),
  [Backup and restore](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/backup-and-restore.md),
  [Capacity](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/capacity.md),
  [Desktop support](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/desktop-support.md),
  [Compatibility](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/compatibility.md),
  [What the node sends to an AI model](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/ai-data.md),
  [Many items and long work](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/long-work.md) and
  [Installing and upgrading with no internet access](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/offline-mirror.md).

### Changed

- **The README and the docs are rewritten around RPA Control**: the README, the
  [architecture page](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/architecture.md) with its diagrams and the
  [desktop bot guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/desktop-bot.md) walk Windows machines that dial out to RPA Control; the direct
  connection is one section
  ([One machine on n8n's network](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/desktop-bot.md#one-machine-on-n8ns-network-the-direct-connection)).
  The operator page is now the
  [n8n operator reference](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md), with the setup command's options, and the earlier security
  review is part of the [threat model](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/threat-model.md#earlier-review). No page moved.
- **The README opens for a reader from outside**: what the product is, one steps document as an example, and the quick
  start before the architecture. Statements that were stronger than the product are corrected, there and on the npm
  page: approval before a run is the default, and the instance policy's `signing.required` makes it a rule; approvals
  made with 0.2's shared key are accepted until 2027-06-30; and what keeps approval out of a coding agent's reach.
- **The guide for coding agents covers two things an agent meets when it builds a bot's workflow through the n8n MCP.**
  n8n may attach RPA Step Signing to a new Run Steps node by itself: the agent reads the node back, does not publish,
  and asks a person to remove it (a run never reads that credential for a key-pair approval). And a form or webhook the
  agent adds asks for a sign-in, or the agent says that it is open. The RPA Control install page says who can read the
  secret files of the compose stack: every user of its host.
- **The workflows that ship with the package have names that say what they do, and no numbers.** Required workflows keep
  `RPA:`, examples start with `RPA example:`. Their files in `templates/` are renamed to match.

  | Up to 0.2.0 | Now | File |
  |---|---|---|
  | RPA: 5 Import a bot | RPA: Import and approve a bot | `import-and-approve-a-bot.json` |
  | RPA: 3 Approve steps | RPA: Approve by email | `approve-by-email.json` |
  | RPA: 7 Agent entry | RPA: Coding agent access | `coding-agent-access.json` |
  | RPA: 6 One-time code | RPA: One-time sign-in code | `one-time-sign-in-code.json` |
  | RPA: 2 Data feed | RPA example: Scheduled bot with self-repair | `example-scheduled-bot.json` |
  | RPA: 0 Connection check | RPA example: Connection check | `example-connection-check.json` |
  | RPA: Hello world | RPA example: Hello world | `example-hello-world.json` |

  The setup command finds the import form and the agent entry under either name and, run after the upgrade, gives them
  their new names in place (the same workflow, id, address and settings). The workflows you imported yourself keep
  their old names: every lookup by name accepts both. Form and webhook addresses, node names, credential types and Data
  Tables do not change.
- **The node needs n8n 2.45 or later, in the 2.x line**: its peer dependency is `n8n-workflow >=2.45.0 <3.0.0` (was
  `*`), optional, so npm never installs it. The deployment runbooks and examples say 2.45 (they said 2.41), and the
  EKS example's default n8n image is 2.45.3.
- **Show the Model Screenshots is off by default** (it was on): desktop AI repair reads the text view of the app's
  controls only, unless the node's **Options → Show the Model Screenshots** is on, the instance policy's `ai` is not
  `"text"` or `"off"` and the steps have a key-pair approval whose approver allowed **Pictures**. Steps that still run
  on an HMAC (0.2) approval send no screenshot: such an approval allows AI repair and never pictures, as the same
  approval re-signed with a key pair does.
- **A desktop step succeeds only when the control shows the change**: `check`, `fill` and `select` read the control
  back and otherwise fail `drift_detected` with a sentence that says what the control shows, and a password field must
  show as many characters as were typed. A step that reported a success it did not have now fails. `read` returns
  `on`, `off` or `indeterminate` for a check box (it returned its label), the selected item of a combo box or list
  (a WPF combo box returned an empty text), and a slider's or spinner's number.
- **More controls count as writes on the desktop**: the runner, the recorder and AI repair read write and destructive
  words in English, German, French, Spanish and Japanese from one list, with more English words (such as add, upload,
  import and accept). A control so named is taken for a write: AI repair does not click it, also on a 0.2 machine run
  by a 0.3 node, and a repair's proof stops there. A desktop repair or import that waited for approval before the
  upgrade is refused by Sign Steps, which says to import or repair it again.
- **The setup command makes key pairs and never prints a private key**: a new install gets an Ed25519 key pair in RPA
  Step Signing and its public key in RPA Step Verification, and `--show-signing-key` prints the public key of a key
  pair the run makes. `--replace-signing-key` makes a new key pair after you type `REPLACE`; on a 0.2 layout it first
  asks for the 0.2 key, hidden, as the Legacy HMAC Key of the RPA Step Verification it makes, and with an API key puts
  RPA Step Verification in place of RPA Step Signing on every Run Steps node, replacing no key while one cannot be
  moved. An HMAC key you have stays as it is until you replace it.
- **The approval asks the approver about AI Repair and Pictures** (AI Repair ticked, Pictures not), which a key-pair
  approval signs with the steps, and **RPA: Approve by email** has the **Re-sign approvals** page.
- **The `rpa-browser` Helm chart runs two pods by default** (`replicas: 2`, `autoscaling.min: 2`; both were 1), spread
  over nodes (`spreadAcrossNodes: true`). The `k8s-browser` Terraform module still defaults to one.
- **The Windows logs rotate under fixed names**: `runner.log` in place of a daily `runner-<date>.log`, and each log
  keeps two older files.
- **Adopting an imported bot waits for a fresh one-time code window only when its run typed a code**, so it is up to
  30 s faster otherwise.
- **The Windows package ships System.Drawing.Common 8.0.34** (was 8.0.10).
- **The compose stack runs Mailpit 1.34** (was 1.32); n8n stays at 2.45.3.
- **The compose stack gives the browser service 4 GB of memory** (was 2 GB): 1 GB for each of its 4 sessions, as the
  Helm chart and the ECS module do.
- **A browser run keeps its debug trace only up to 32 MiB**, as a file and as text once unpacked: a larger trace is not
  read or attached, and the failure says so in `details.traceNote`. Pictures and removed bodies are no longer unpacked
  while a trace is scrubbed.
- **RPA: Approved steps no longer saves its successful executions**: it runs once for every bot run, and n8n kept the
  steps of each.
- **RPA example: Scheduled bot with self-repair** comes with an empty address on its alert node (it held
  `ops@example.com`).
- **The sample site** (repository only) uses neutral names for its accounts and its notices page, so a bot recorded on
  the 0.2.0 sample site meets a changed page.

- **The approval emails and the review page show each changed step before and after.** For each step a repair
  changed, added or removed, a line gives the step as it was in the approved version and a line as it is now
  (`Step 7 was: …`, `Step 7 is now: …`), for at most 10 steps and 400 characters a step. The lines follow the order of
  the steps now. What a step was comes from the stored row of the approved version, and only when its signature fits,
  never from what the repair sends. The subjects of the approval request and of the signed and not-signed emails, and
  the review page titles, name the version with the first 8 characters of its steps hash, `version 3 (51d1d3ba)`, so
  two step lists sent under one version number do not read alike. When signing changes the hash (the approver marked
  a step as a write), the signed email names both. With an approved version whose signature fits, the desktop
  approval email says what changed from that comparison only, and labels each step from it (as approved, changed, or
  not in that version). Run the setup command after the upgrade so that **RPA: Approve by email** and the import form
  get these texts.
- **The agent entry's `doctor` says what each item is needed for** (`neededFor`: `browser bots`, or
  `browser and desktop bots`), and the fix of the browser service, the Site Login and the One-Time Code Workflow
  starts with `Only for browser bots`, so an install with desktop bots only is not told that it is incomplete.
  `approve` with desktop steps says why the agent entry cannot send them and where they go instead. For what the
  setup command records (approval by email, the approver, Notify approvers), the fix says first that running the setup
  command again is all it takes when the person set it up after setup last ran.
- **Browser AI repair reads destructive words in German, French, Spanish and Japanese too** (`löschen`, `supprimer`,
  `eliminar`, `削除`), from the word file the desktop already reads. It refuses a control whose name, text or address
  has one. A few of those words are English words too (`payer`, `suppression`, `remover`): a repair stops there on an
  English site as well.
- **A step document must keep the signing limits to be read at all**: a name of 1 to 1,024 characters and a start of
  at most 512, with no control characters, and objects and lists nested at most 64 levels deep. Before, such a
  document parsed and ran, and only the key-pair approval refused it; now the step check, the import form and Run Steps
  refuse it with the same sentence, and a document nested thousands of levels deep is refused before anything walks it.
- **The approval forms say "for example 7, 9".** The field **Any other step that saves, sends or submits** on the
  approval and import forms showed the grey example `7, 9`, which read like a value that was filled in.

### Fixed

- **AI Repair no longer fails its proof because of an approved step.** When an approved step before the repaired ones
  matched by its fallback and had the same name as a step the repair wrote, the proof blamed the repair: the run ended
  `incomplete`, no version went for approval, and the next runs did not try again. The proof now judges the repair's
  steps by their position (seen after the sample site's Shuffle).
- **A sign-in the site keeps on another of its sign-in pages stops there.** When the site asks for another kind of
  code than the step types, such as a code by email for steps that type an authenticator app's code, the sign-in step
  now stops `auth_blocked` and says what the site asks for and what the Site Login has. Before, the step reported
  success after 5 s, the run failed `drift_detected` at a later step, and AI Repair could start.
- **Messages that say what to do.** The guidance for `not_found` and `incomplete` no longer restates the error, and a
  refused download type, an invalid step document, a step that opens a site that is not allowed and a form that posts
  to one each name the option to change. `lock_lost` names the queue operation that got it. A repair's approval email
  says `as approved in version N` for a step the repair kept and `the AI describes it as` for one the model wrote (it
  said "the author calls it" for both). An evidence line says "1 row". With **Source** on automatic, Playwright code in
  Python, Java or C# is refused at once with what to record instead.
- **The setup command waits for an n8n that is still starting** in its container, up to 60 s, instead of sending a
  person to make an API key. `--browser-url` without `RPA_BROWSER_TOKEN` uses the project's RPA Browser as it is and
  says so, or stops when there is none; an option it cannot use is answered in one line. The one-time-code workflow's
  notes say to pick **RPA: Approved steps** on **Get app steps** whatever the source, because n8n checks every node
  before it publishes.
- **A second click on an open menu keeps it open (desktop).** A click on a menu that opens a submenu, or on a split
  button, opened it when it was closed and closed it again when it was open, so steps that click the same menu twice,
  as an AI repair may write them, failed on their next run; and a menu that did not open still counted as a success.
  An open menu is now left open, and one that does not show itself open within 2 seconds fails the attempt with
  `the menu did not open`: the step tries again inside its timeout and then fails. The repair's `expand` follows the
  same rule.
- **The setup command run again names the approvers.** Its `Approvers:` line showed no address on a run after the
  first; it now shows the addresses on **Sign steps** → Approver Allowlist, and leaves the line out when there are none.
- **The docs say what the code does.** Every page was checked against the code, statement by statement, and about a
  hundred statements were corrected. The ones a reviewer relies on: with a Site Login, a POST to a page under **Pages
  Where the Password May Be Typed** and requests between sites under **Sites Allowed in Embedded Frames** pass at any
  moment of a run (the field's description now says so); while the Legacy HMAC Key of RPA Step Verification is filled,
  a workflow that runs bots holds a key that can make 0.2 approvals; the compose stack runs RPA Control's migration
  and service as one database role, so there the audit guard stops mistakes, not a compromised service; fifteen
  settings, not thirteen, take no expression. Three deploy instructions that failed as written are corrected: the
  browser chart's install needs `n8n.namespaceSelector`, the browser module's `authentication_ref` is an object, and
  the EKS example has no `n8n_license_key_secret_ref` variable.
- **The compose stack passes RPA Control's approval switches.** `RPA_CONTROL_APPROVE_NEW_MACHINES`,
  `RPA_CONTROL_REQUIRE_POLICY` and `RPA_CONTROL_TRUSTED_PROXIES` set in `.env` now reach RPA Control; before, setting
  them there did nothing, and machines enrolled with a shared token did not wait for approval.
- **The ECS module's first install.** The migration task now depends on the role passwords, so the targeted first
  apply the module's README gives writes them and the migration can start.
- **The setup command says "ready" when n8n is.** On the way through n8n's command line it now waits 30 s after its
  last publish before it prints its result: a running n8n takes up such a publish on its own cycle, up to about 20 s
  later, and serves the earlier version until then, so a coding agent's `doctor` called right after setup could still
  answer that approval by email was not set up.
- **Two runs at once with a corrected Site Login password try one login between them, also without RPA Redis.** After
  the corrected password failed too, a run that had started before that failure could still read the older breaker
  from its own copy of the workflow's static data, put it back in place of the newer one and try the same password a
  second time. The newer breaker now wins.
- **A run cancelled during sign-in, or over its time budget, ends**, also over a remote browser connection that went
  silent: each part of closing the session gets 5 s. A download that runs out of time says
  `download did not finish within N ms` (it said "canceled"), a screenshot Chromium could not capture is tried once
  more within the step's time, and an overlay that could not be dismissed fails its step, naming the overlay, instead
  of stopping the n8n process.
- **A pop-up handler clicks its `click` control inside the pop-up `target` finds.** It clicked the first match on the
  page, which could be a control of the page behind the pop-up. Only when the pop-up holds no such control is the first
  match on the page clicked, with a warning in the log of the step during which it happened.
- **The approval emails and the review page list an inserted step as added**, not as a run of changed steps that each
  took a neighbour's place; a step list too long to line up is compared in place, and says so.
- **`workflow new --pattern one-bot-schedule` and `bot-with-repair`** list the One-Time Code Workflow among the
  settings to fill.
- **A Windows install whose enrollment or first install failed can be run again**: the undo signs the user it created
  out before it removes its data, and lists what it could not remove with the command that does.
- **A WebView2 date field whose parts were just filled is never read with its old value**: `read` waits up to 1.5 s for
  the field's value to match its parts, then fails `drift_detected` (`the field's value and its parts disagree, so the
  value was not returned`), and a snapshot leaves such a value out.
- **The Windows installer, `rpa` and the RPA Supervisor say what went wrong when RPA Control cannot be reached.** The
  advice after the reason fits the route the connection took and the kind of failure, so a machine with no proxy is
  not told to check `-Proxy`. A refused certificate names each cause that applies (`it is not for <host>`; its chain
  does not lead to the pinned CA, or without one to an authority Windows trusts). `rpa set-route` and the installer
  show the proxy's address (they showed `<hidden>`); a user name, a password and a PAC URL's query stay hidden. The
  installer run again with `-ControlUrl` on an enrolled machine refuses at once, without asking for a token. An
  install no longer writes a `FAIL` line about a machine that is not enrolled to `supervisor.log` before its own
  enrollment. `rpa status` says in the line `Connection to RPA Control:` whether the RPA Supervisor is connected to
  RPA Control now and, when not, the time and the last reason; the line `Supervisor's last failure` now reads
  `Last sign-in or sign-out failure of <user>`. On a machine that dials out, its mode line says that the bot user is
  signed in for each run RPA Control sends (it said "when n8n connects").

### Security

- **A write control inside a web view is protected like any other (desktop runner).** In an app whose interface is a
  WebView2 page, an action on a control the policy lists under `writeControls` could run without `write: true`, and AI
  repair could act on it before approval: the page's elements belong to a helper process and the window to the app,
  and the runner's two checks each looked at a different one. Both now count a helper process as the app it descends
  from, and refuse where the helper cannot be told. Apps without helper processes (WinForms, Win32, WPF) were not
  affected. The Windows package up to 0.2.0 is affected: upgrade the machines that run such an app
  ([GHSA-9w7r-275c-7fmw](https://github.com/jb-n8n/n8n-nodes-rpa/security/advisories/GHSA-9w7r-275c-7fmw)). A web
  view's write controls stay listed under the app's exe. New with this: AI repair's trial click on a step it added
  (probe mode) clicks a command inside a web view only when the policy also lists a write control under the helper's
  exe (`msedgewebview2.exe`), because a page can change without the app changing
  ([Windows install](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md)).
- **When a browser session does not close cleanly, the redirect guard keeps refusing the requests it holds** instead
  of letting them through.
- **The desktop runner refuses to start when its policy lists a helper program in a folder that someone other than
  administrators can change**, naming the program and who can change the folder. `RpaPolicy.exe check` runs the same
  checks, and an upgrade refuses such a policy before it changes anything. A helper counts as the run's own only while
  it descends from a process the run started, and a started process's id only while it still belongs to that process.
- **Desktop AI repair never clicks a command whose name has no letter before approval**, such as an icon-only button
  (a trash can, a send arrow): there are no words to read, so the runner refuses it. List such a button under the
  policy's write controls if it writes, or approve a step that clicks it.
- **The desktop runner refuses a token shorter than 32 characters.** The installer writes 48.
- **Sign Steps refuses a key-pair approval of a start URL that is not written plainly**: an international host must be
  written in its `xn--` form.
- **The `n8n-nodes-rpa` command opens an input file once and checks and reads it through that handle**, so a file put in
  its place meanwhile is never the one read, and a named pipe is refused without waiting for a writer.

### Upgrading from 0.2.0

Nothing stored is renamed: the node type `playwright`, the credential types and their fields, the Data Tables
`playwright_steps` and `playwright_runs`, and the approvals of 0.2.0 (`pw-steps/2`) are read as before. The node stays
at version 2. In this order:

1. **Check n8n's version**: 2.45 or later, in the 2.x line
   ([Compatibility](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/compatibility.md)).
2. **Upgrade the node in n8n first**, the way you installed it
   ([Upgrade the node](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operator.md#upgrade-the-node)).
   On the compose stack, keep `.env`, update the repository and run `docker compose up --build -d`, which builds the
   browser of this version too. Elsewhere, move the browser service to `rpa-browser:0.3.0` with the node: its
   Playwright is still 1.63.0, and `BROWSER_GATE_REQUIRE_POLICY` needs it. The Windows machines follow later (step 7):
   a 0.3 node runs bots on 0.2 machines, which n8n keeps reaching directly.
3. **Run the setup command once**, with the options you set it up with: `npx n8n-nodes-rpa@0.3.0 setup`, or in the
   compose stack
   `docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup` (with no
   internet access, the installed package's `setup.mjs`, not `npx`). It gives the import form and **RPA: Coding agent
   access** their new names, brings every shipped workflow your project has up to date (it asks before it changes one
   somebody changed in n8n, and without a terminal keeps it), and makes and publishes **RPA: Approved steps**, which it
   picks on the import form and the agent entry. Workflows you imported yourself keep their 0.2.0 names until you
   rename them, and nothing breaks if you don't (see [Changed](#changed)). For **RPA: Operations**, run
   `setup --alerts <address>` afterwards, on its own: it takes no other setup option but how to reach n8n.
4. **Move to key-pair approvals**, as
   [From 0.2 to key-pair approvals](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/security.md#from-02-to-key-pair-approvals)
   says. Until then your 0.2.0 approvals keep running, with a hint that names their last day: 2027-06-30, or an
   earlier `acceptHmacUntil` in the instance policy. From the next day they are refused. The steps, numbered as on
   that page:
   0. Have the 0.2 signing key at hand: step 1 overwrites it in RPA Step Signing, and nothing can show it again. Use
      your copy from 0.2.0's `setup --show-signing-key`; without one, on a self-hosted n8n,
      `n8n export:credentials --id=<the id of RPA Step Signing> --decrypted --output=<file>` gives it as `secretKey`,
      where n8n runs, as n8n's user. Delete that file afterwards. Without the key, the bots approved in 0.2 must be
      approved again.
   1. Run `npx n8n-nodes-rpa setup --replace-signing-key` at a terminal, with an API key. Before you type `REPLACE`,
      it says what the replacement loses and lists every Run Steps node that holds RPA Step Signing. It asks for the
      0.2 key and checks it against your 0.2 approvals (with the API key scopes `dataTable:list` and
      `dataTableRow:read`), then writes RPA Step Verification with the new public key and the 0.2 key as its **Legacy
      HMAC Key**, puts it in place of RPA Step Signing on those nodes, and only then writes the key pair. When a node
      cannot be moved, the key is not replaced: the run names the node and what it changed already. Archived
      workflows are not looked at. Through n8n's command line, without an API key, it stops before it changes
      anything when a Run Steps node holds the key.
   2. Only when you went on without the key, or RPA Step Verification was there already: paste the 0.2 key as its
      **Legacy HMAC Key**.
   3. Run `npx n8n-nodes-rpa check layout --fix`, so that no Run Steps node holds RPA Step Signing and every bot that
      calls RPA: Approved steps may call it, and act on what else it finds.
   4. When the instance policy lists trusted keys, add the new one:
      `npx n8n-nodes-rpa keys trust <fingerprint> --policy-file <the policy file>` (or with `RPA_POLICY_FILE` set as
      n8n has it).
   5. Set up **RPA: Approve by email**.
   6. Re-sign the 0.2 approvals on its **Re-sign approvals** page, after reading the list.
   7. Empty the Legacy HMAC Key. Bots approved only in the 0.2 format then stop until they are approved again.
5. **Bots handed over by the 0.2.0 import form read `playwright_steps` themselves.** In one project, where the setup
   command puts everything, that keeps working. Hand a bot over again from the import form (or pick **RPA: Approved
   steps** on a copy of the new workflow's **Get active steps**) before you move it to another project.
6. **Desktop bots**: steps that reported a success they did not have now fail, a `read` of a check box returns `on`,
   `off` or `indeterminate`, more controls count as writes, and desktop AI repair sends no screenshot unless you turn
   on **Show the Model Screenshots** and the steps are approved with a key pair and **Pictures** (see
   [Changed](#changed)). Run the desktop bots once after the upgrade, and import or repair again a
   desktop import or repair that was waiting for approval. A browser bot with AI Repair on a German, French, Spanish
   or Japanese site may now stop at a control it clicked before, because its name reads as destructive: approve a step
   that clicks it. A bot whose name or start holds a control character no longer runs: import it again under a plain
   name. In an app whose interface is a web view (WebView2), a step that acts on a listed write control without
   `write: true` is now refused, as in every other app: approve the step as a write. Upgrade the machines that run
   such an app first (see [Security](#security)).
7. **Upgrade the Windows machines one by one**, when it suits you, with the new release's `Get-Rpa.ps1` and the same
   `-User` and ports as the first install
   ([Upgrade and uninstall](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md#9-upgrade-and-uninstall)).
   The upgrade first runs the new runner's policy check, and refuses, changing nothing, when a `helperProcesses`
   pattern points into a folder that someone other than administrators can change: move such a program first. A runner
   token you wrote yourself needs at least 32 characters. Until a machine runs 0.3.0, a step set with a `readTable`
   step or a row target fails `runner_unavailable` on it before the run starts.
8. **Move a machine to RPA Control when you choose**: Direct keeps working. Upgrade the machine to 0.3, run
   `rpa enroll -ControlUrl <url>` on it (only an install made with `-Unattended`), then
   `npx n8n-nodes-rpa machines migrate … --machine "<credential>=<machine>"`, and the same with `--apply`
   ([Moving from a direct runner](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/operations.md#moving-from-a-direct-runner)).
9. **The `rpa-browser` Helm chart now runs two pods**, which doubles the browser's resource requests. Set `replicas: 1`
   and `autoscaling.min: 1` to keep one.
10. **A log shipper that reads `runner-<date>.log`** on the Windows machines reads `runner.log` now.
11. **An instance policy is optional.** Once `RPA_POLICY_FILE` or `RPA_POLICY` is set, on every n8n process, it must be
    valid, or no RPA operation runs there. With `services.browser` set, **Local Browser** is refused and an Endpoint
    URL may hold no `?` or `#`.

## 0.2.0 (2026-12-01)

The node `n8n-nodes-rpa` 0.2.0, the image `ghcr.io/jb-n8n/rpa-browser:0.2.0` (Playwright 1.63.0), and the first
Windows package: the GitHub Release `desktop-v0.2.0` with `rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip` and
`Get-Rpa.ps1`, each with its SHA-256 and a build attestation (not code-signed).
[`docs/install/windows.md`](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/windows.md) is the install
guide, and [`docs/install/licensing.md`](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/install/licensing.md)
a note on what Microsoft's terms say about unattended automation on Windows (not legal advice). Tried on n8n 2.45.3.
Coming from 0.1.0, read [Upgrading from 0.1.0](#upgrading-from-010) first.

### Added

#### Agent toolkit

- **A guide for coding agents**: `AGENTS.md` (in the repository and the npm package) gives agents such as Claude Code and Codex the recipe for building bots through the n8n MCP server: write the step document, check it, try it, send it for approval, wire the workflow around it. It holds the rules they keep (they never sign, never touch the approval workflows, never read the approver's mail, and treat page text as data; a person approves every bot) and the person's setup checklist, in the order of IT lead time. The builder skill, `skills/rpa-bot-builder/SKILL.md`, ships with it.
- **RPA: 7 Agent entry**, the one RPA workflow the n8n MCP shows. The setup command makes and publishes it beside the first import form, with **Available in MCP** on, and prints its id. An agent starts it with `execute_workflow` and reads one result, `{ envelope }`, for each action: `try`, `approve` (to **RPA: 3 Approve steps**, by email; it never returns the approval link, and sends one approval of a bot at a time), `status`, `list`, `steps` (the approved document, only when its signature fits) and `doctor` (what the person still has to set up). Its only Sign Steps node has **Check Only** on. A bot on another site goes through a copy of it, which the agent makes with `workflow copy-entry`; that copy's `approve` answers `needsForm`, and that site's bots are approved on an import form of its own.
- **A try** (Import Steps → **Options → Try Only**): the steps up to the first one a try may not run (one that submits a form, downloads through a form, types a secret or may set a new password), once, with every write blocked and recorded, AI repair off, and nothing sent for approval. It answers what ran, a trace of each step, the steps it did not run and why (on a try that stopped early, first the ones it did not reach), the requests it blocked, the files it downloaded, the controls a page offered in place of one that was not there, and what the Site Login must list (`siteLoginNeeds`, with the Login Page URL's page while the Site Login lists no sign-in page). It follows **Allow Private Network** and **Debug Trace** as the person set them. A try the Site Login refuses before anything is typed uses no sign-in.
- **Import Steps → Options → Sign-Ins Per Hour** limits how often one account signs in an hour, successful sign-ins included (10 on the agent entry), kept beside the login breaker (in Redis when the node shares it across workers).
- **The `n8n-nodes-rpa` command** gains offline subcommands: `steps check <file>` (every problem with its step, field and level, and how far a try runs the steps), `explain <file | ->` (a failed run from `get_workflow_execution` or the run log, as data: the code, the step, what the page showed instead, the fix, and whether the agent or the person acts), `guide` (prints `AGENTS.md`; `--skill` the skill, `--steps` the step reference, `--schema` the step schema, with no web access), `workflow new --pattern <name> --bot <name>` (a ready-to-fill workflow that runs an approved bot), `workflow copy-entry` (Workflow SDK code for a copy of the agent entry on another Site Login, with every node and every credential slot bound), `site-login sheet [--from <try result>]` (every RPA Site Login field with what to fill in) and `help`. With `--json` each prints one JSON object (`ok`, `command`, `data` or `error` with `decidedBy`); exit 0 ok, 1 usage, 2 problems in the input, 4 a failed run explained. Run them at the node's version: `npx n8n-nodes-rpa@<version> <command>`.
- **Workflow patterns** for `workflow new`, as Workflow SDK code for the MCP's `create_workflow_from_code` or as workflow JSON: `one-bot-schedule`, `many-logins-code-export` (many logins in turn, with the One-Time Code Workflow, optional exports and each file written to disk), `desktop-bot` and `bot-with-repair`. Each runs only the approved row, signs nothing and holds no secret.
- **The error catalogue**, `dist/error-catalogue.json` in the package: every error code with its causes, the fix, who acts on it (`decidedBy`: agent or person) and a link to the errors reference at the version's tag. `explain` reads it.
- **The step schema covers desktop step documents too** (`dist/schema/steps.schema.json`).

#### Windows desktop bots

- **Desktop steps** (`"surface": "desktop"`): Run Steps drives a Windows app through the RPA desktop runner, with the new **RPA Desktop Runner** credential. UI Automation locators, and the verbs `click`, `doubleClick`, `fill`, `select`, `check`, `waitFor`, `read` (also of the clipboard), `key` and `expectFile` (a file the app saved, returned to n8n like a download). They are signed and approved like browser steps, with the steps that save, post or submit marked as writes.
- **The Windows package**: the desktop runner (`RpaRunner.exe`, TLS and a token), the policy tool (`RpaPolicy.exe`), the **RPA Recorder**, the **RPA Supervisor** service and the ERP Demo sample app, for Windows Server 2019 or later (Windows 10 1809 and 11 with automatic sign-in or a person signed in).
- **Install in one command**: `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` downloads the package, checks its SHA-256 (and its build attestation where the GitHub CLI is signed in), unpacks it under `C:\Program Files\RPA package\<version>` and runs the installer, which lists what it changes and asks for `YES`.
- **The installer's ending** says what is installed and the one thing to do next. Where everything is, and the steps that ran, go to `install.log` in the install folder. After an unattended install at a console it asks whether to show the Connection Line with its token.
- **Nobody signed in**: on Windows Server a new bot user is unattended by default (`-Unattended`). The RPA Supervisor signs the bot user in when n8n connects and out after it. `-AutoSignIn` and signing in by hand are the other modes.
- **A local policy** on the Windows machine, which only administrators change, lists the apps the runner may start and the buttons and keys that count as writes. The policy tool shows a change in plain lines and applies it after an administrator says yes.
- **The RPA Recorder** records a person's work in a Windows app as steps, asks after **Finish** which values change from run to run, and saves to `Documents\RPA recordings`. **Allow this app…** allows the app and protects the buttons the recording clicked that save, post or submit, in one question; for an app allowed before, the question says that bots approved earlier stop at those buttons unless that step was ticked as a write. **Open the import form** opens n8n's form with the recording's path on the clipboard. The recorder does not read password boxes, uploads nothing and holds no login. Tried on WinForms and Win32 apps.
- **The `rpa` command** (`C:\Program Files\RPA Runner\rpa.cmd`): `rpa connection [-ShowTokens] [-Address …]` prints the **Connection Line**, one line with the address, token and fingerprint that n8n needs; `rpa status`; `rpa policy apply <file>`.
- **The Connection Line's address**: without `-Address`, the one this machine has on its route to n8n when `-AllowFrom` names one address, else the computer's name. Behind a NAT the installer asks once for the name or address n8n can reach, and `rpa connection` and upgrades keep it.
- **A browser on the Windows machine**, only with `-WithBrowser`: Chromium behind a token gate with its own certificate, in the second zip. Adding or removing it lists what changes and asks for `YES`; an upgrade keeps it or its absence.
- **Third-party notices** in each zip: its section of `THIRD-PARTY-NOTICES.md` and the licence texts of what it ships, copied from the components by the build. Playwright's FFmpeg build is not shipped: nothing in RPA records video.
- **The desktop test bed**: `deploy/terraform/modules/aws-ec2-desktop-runner` runs the package on a Windows Server 2022 VM on EC2.

#### AI repair

- **Desktop steps repair themselves**: with a chat model on the Model input, **AI Repair** on and a **Goal**, Run Steps repairs signed desktop steps when a step no longer finds its control (a button renamed, a command moved to another menu, a new dialog in the way). The model sees the app's window as UI Automation describes it, with typed values and secrets masked, and, with **Options → Show the Model Screenshots** (on by default), a screenshot of the run's own windows, in which the runner covers password fields, typed values, secret variables and clipboard texts with black boxes. Before approval the repair only opens menus, selects tabs and list items, reads, and clicks buttons and items whose names read like neither a write nor a destructive action (the words are English). Whatever the app's language, it clicks no command in a dialog, and none at all until the runner's policy lists a write control of the app. It never runs a declared write step, never changes one and never moves a step that types a secret variable. The repaired steps are proved in a fresh start of the app and come to **RPA: 3 Approve steps** whole, as the next version. Tried on the ERP Demo sample app.
- **A failed repair does not try again** for the same steps: the next runs fail as without AI Repair and say so, until a new version is approved, the **Goal** changes or **Options → AI Repair Reset Key** gets a new value.
- **Steps that AI repair cannot repair run without it**: with several download steps, a download in `paginate`, or a download and an `extract`, the steps run with AI Repair on, but a drift fails `drift_detected` with the reason, each result says why in `repairOff`, and `steps check` warns.
- **A repair that goes in circles stops early** (`incomplete`: `the repair went in circles`), and a repair that fails after a chat model call says how many calls and tokens it used. The error item carries `llmCalls` beside `llmTokens`.
- **The repair's approval emails** (template 3) list every step of the repaired bot as a sentence, and say what changed compared with the approved version. They compare only with a version whose signature fits (the new **Check the approved version** node); without one they say that every step must be read. A description the chat model wrote reads `the AI describes it as`, on the import form's review page too.

#### Set up, import and approve

- **The setup command**, `n8n-nodes-rpa setup` (the package's bin): it makes the **RPA Step Signing** key, with a Connection Line the **RPA Desktop Runner** credential, and imports and publishes **RPA: 5 Import a bot** at `/form/rpa-import` (an address with an id when another form has that one). Run where n8n runs, as n8n's user, it needs no API key: it works through n8n's own command line, after checking that it reaches the running n8n's database. Elsewhere, or with `--api-key`, it uses n8n's public API and an API key. Run again, it fills only what is empty on a form it finds (the RPA Desktop Runner, the RPA Browser, the Site Login, Allow Private Network), never replaces what is set, and with `--browser-url` and an API key replaces only the address and token of an RPA Browser you have, keeping its other settings, when you answer `y` at a terminal and the new ones pass the node's own test (where it cannot run, after a second `y`). Its last lines say what the run changed, on the form and on the agent entry.
- **Setup options**: `--approver`, `--form-login basic` (a user name and password instead of n8n's sign-in), `--site-login <name>` and `--allow-private-network` for **Import steps** and **Sign steps**, `--sample-site` (a Site Login for the compose stack's sample site), `--windows` (asks for a Windows machine's Connection Line), `--code-workflow <name>` for the One-Time Code Workflow on **Import steps** and on the agent entry's **Try steps** and **Import for approval** (picked by its name, as a typed value; one set already is replaced, and the command says so), `--desktop-runner <name>`, `--signing-key <name>` when your project has several RPA Step Signing credentials, `--new-workflow --site-login <name>` for a second form, that Site Login's own, at an address of its own, and `--verbose` for every step it takes. Brought up to date, a form keeps its One-Time Code Workflow.
- **Setup run again** reuses what your project owns (its RPA Step Signing and RPA Browser whatever their names), asks before it replaces a Connection Line, lists how a form it made, or RPA 0.1.0 made, differs from this version's template and asks `Update this form to this version? (y/N)`. It tests a Windows machine's Connection Line before it uses it and offers to correct one that fails. A line for a machine your project has no credential for asks whether it is another machine, which gets a credential of its own. It ends by saying whether the Windows machine is connected (through n8n's command line only a line given to this run can be tested, and the command says so), and with what to do next, the form's address last.
- **Approve on the import form**: **RPA: 5 Import a bot** opens with n8n's sign-in, shows each imported step list on a review page and signs what you approve, recording the n8n user who approved, who must be on **Sign steps → Approver Allowlist**. Approval by email (template 3) stays an option for a second person (`approval` in the template's **Settings**).
- **The review page** shows each step as a sentence built from the step itself (its action, target and value), the author's description beside it (grey, or red when it names another action, another site or a value the step does not hold), the Site Login it signs for, a mark on a step that finds its control by its row or place, and the steps that save, post or submit as tick boxes.
- **Every import ends in a workflow that runs the bot**, for every source: a UiPath project, a Chrome Recorder export, Playwright code, an RPA recording or a step document (steps you wrote). **Import Steps** works out the source from the file. Its test run also proves step lists that download several checked files or take a screenshot.
- **The workflow the form hands over** is named after the bot, has its RPA credentials picked (by name and id, never a value), reads the active steps from `playwright_steps` each run, writes a run log row to `playwright_runs` (with the code, message, guidance, returned file and account), ends a failed run as failed so an Error Workflow runs (its message gives the first failure, then how many more failed and their codes), names the form that made it, and says in its notes what to set. For a bot that types a secret, it picks the **RPA Secret Variables** credential by its name, and the last page and the notes say what goes into it. From a Site Login's own form (**Import Steps → Options → Hand Over a Place for Accounts**), it reads the accounts from a Data Table before each run.
- **Change an approved bot, or sign it again**, on its form: leave **Bot file** empty and type the bot's name, then choose **Sign the approved steps again, unchanged**, **Change values** (a page of fields, one per value the steps type, choose or open, and per name a browser step finds its control by, up to 80) or **Change the steps as JSON**. The review page lists what changed (old → new values, steps added, removed and moved) and warns when the approved version's signature does not fit this form's key and Site Login. The change, values, question and review pages wait 10 minutes for an answer, and say so.
- **Versions**: an approved change is the next version (the review page and the last page say `version 2, replacing version 1`), a version number is used once, one approval per version signs, and two approvals at the same moment leave the last one running. A file uploaded under a running bot's name is its next version too.
- **A UiPath project's values become start values** of the generated workflow (never a secret, a password-like name or a Site Login value), and UiPath imports walk Retry Scope, Try Catch, While, Switch, Flowchart and State Machine bodies.
- **Sample bots** for the sample site ([docs/samples](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/samples)), and guides for a first browser bot, a first desktop bot, recording, moving a bot and [one bot with many accounts](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/guides/many-accounts.md).

#### In the node

- **RPA node version 2**: a new node starts with **Runs On** at **A browser** (four credential slots on Run Steps), shows RPA Redis only with **Share Login Breaker Across Workers (RPA Redis)** on, and has Signature and Approved By on its Settings tab. A saved version 1 node keeps version 1 and shows, keeps and runs what it did. The templates and the generated workflows use version 2.
- **Runs On** on Run Steps and Import Steps chooses which credential slots the node shows: **A browser**, **A Windows desktop app**, or **Browser and desktop apps** (version 1's default).
- **RPA Secret Variables**, a credential for passwords and other secrets that steps type as `{{var.name}}`: masked everywhere, typed only by signed steps, and, with **May Be Typed Into** filled, only into the apps and site hosts it lists.
- **New browser steps and options**: `press`, `hover`, a `click` with `modifiers`, `when` on a hidden element or a variable, `fill.secret`, a `select` of several values, `{{var.name}}` in a locator's name or text (not in a step that writes or signs in), and a `signIn` that sets a new password the site forces (`changePassword`, error code `password_change_failed`), also behind a link (`via`), and signs in again with it (`signInAgain`).
- **One-time code from a workflow**: a sign-in's `totp` with `"source": "workflow"` types the code that **Options → One-Time Code Workflow** returns (for a code from an email or an app); `totp.via` and `totp.check` click through a factor choice and tick boxes such as "Trust this browser". The code workflow gets `requestedAt` and `account`, the Site Login's user name (never a secret). After a rejected code it asks once for a new one, and never types the rejected code again; a run that ends on a refused code opens the login breaker for that account, as `login_failed` does (no code at all, such as a timeout, does not). The review page says such a sign-in takes its code from the One-Time Code Workflow.
- **Template RPA: 6 One-time code** gets the code from an email, an authenticator app on the Windows machine, or a person (its form is at `/form/rpa-one-time-code`). From an email it takes only a mail from an address listed in `sender` (compared whole, never the display name) that came after the sign-in asked (less `clockSkewSeconds`, 5), is for this login (`mailFor`: the user name in the mail or the address it goes to) and was not used before (remembered by its id); with two such mails of different codes it takes none and stops, so a shared mailbox cannot hand one login another login's code.
- **One Site Login, many accounts**: with the username as an expression on the items, the login breaker, the run lock and the block after a password change are kept per account, and a run's item carries `account`, the user name it signed in with (never the password).
- **A control that is not there says what the page shows instead**, for a step that acts on it and for a wait that never sees it: the message lists the page's visible links and buttons, or its fields, nearest in name first, and the error item carries them in `details.missingControls`.
- **A failed run keeps the files it downloaded** before the failure, when it fails `drift_detected`, `not_found`, `site_down` or `incomplete`: on the error item, under the binary names a successful run uses, and listed in `details.files`.
- **Sign Steps**: **Approver** can be **Who Signed In to n8n on the Approval Form**; **Approved By** may be empty when the Approver Allowlist holds one address; **Check Only** checks an approved version's signature without signing.
- **The RPA Browser credential**: **Certificate Fingerprint (SHA-256)** for a `wss://` browser server with a self-signed certificate (checked before the token is sent), and a **Connection Line** field. The `rpa-browser` image's gate can serve TLS, read its token from a file and listen on a chosen address: the 0.1.0 image does not read these settings.
- **Optional groups**: one sign-in serves several exports, and a run skips the ones an account does not need. On the review page the approver writes `9-14 exportSales`; those steps are signed with `"runIf"` and run only when the run variable `exportSales` is `true` (any case, spaces trimmed). `false` or no value skips them, and the Data output's `skippedGroups` says which and why; any other value is a configuration error before the browser opens that points at **Options → Variables**. A variable condition (`when`) on a step with an allowed request is refused. A group never holds the sign-in, and a group that holds a check may not come before a write. Browser steps only.
- **Requests found on the test run, allowed on the review page**: the import's test run stops and records every write the steps' own page tries (step, method, host and path; never sent), the review page lists them as `Step 7 sends POST portal.example.com/export.asp`, and each ticked one is signed on its step as `"allow"`: a run sends exactly that, only while its step runs, at most 3 times. Only POST, PUT, PATCH and DELETE are learned, at most 50 listed. Steps the test run stopped in at a form post that would load a new page come to approval partly replayed (any other stop fails the import, naming what was blocked); **RPA: 3 Approve steps** refuses those (approve them on the import form). A run that passed without a blocked request says a signed run stops at each one left unticked. The query string of an allowed request is not checked. A blocked request in a signed run says the line to add under **Other requests to allow**. After such a step, and after each step of the import's test run, the run waits for the requests the step started for at most 2 seconds, and never for an event stream or a request open longer than 2 seconds, so a page that polls does not slow each step down to its timeout.
- **RPA Site Login: Approvers May Allow Requests**: turned on, a request the approver allowed passes on the Site Login's sites without a line in **Forms It May Submit**. Off by default: credentials saved before this version keep the strict rule (the request must also be in Forms It May Submit) until the field is turned on. The setup command turns it on for the sample site's Site Login it makes.
- **TOTP Secret takes an `otpauth://totp/` link** (an authenticator's QR code or export) as well as the key; a link for codes other than SHA-1, 6 digits, 30 seconds is refused. A key with a character outside base32 or shorter than 16 characters stops a run whose steps make a code from it, before the browser opens, as a configuration error that does not quote it; a run that makes no code from it is not stopped. A code made from the key that the site refuses stops the run `auth_blocked` and opens the login breaker for that account, as a wrong password does (in 0.1.0 it failed later as a changed site, run after run); a corrected key gets one try. The many-accounts guide says how to give each account's key to the Site Login, so a code needs no Windows desktop.
- **New error code** `runner_unavailable`; `busy` also means a desktop runner busy with another run. A failure's guidance is on its error item too (`details.guidance`). `browser_unavailable` names `rpa status` on the Windows machine by `rpa.cmd`'s full path.

### Changed

- **The template `RPA: 1 Create tables` is gone.** Templates 2, 3 and 5 and the generated workflows make the Data Tables when they are missing.
- **RPA: 2 Data feed** ends a failed run at **Stop and Error**, so it shows as failed in n8n, after it writes the run's row to `playwright_runs` and sends an alert that says what to do and names a version still waiting for approval.
- **RPA: 3 Approve steps** asks for approval of desktop steps too, says `version N`, and lists the steps as sentences built from the steps; Sign Steps refuses when those sentences differ from the steps it signs.
- **An approval by email that Sign Steps refuses is not a rejection**: RPA: 3 Approve steps marks the row `failed` (0.1.0: `rejected`) and mails the approver why, and RPA: 2 Data feed does not repair that bot again while that row is newer than the version in use. It also mails the approver when it does not send steps for approval, and does not move the active row back to pending when the same steps are sent again.
- **A generated workflow's browser Run steps has AI Repair off**, also for UiPath projects (0.1.0 had it on); its note says how to turn self-repair on.
- **After `login_failed`**, a corrected username, password or TOTP Secret gets one try without a new **Login Breaker Reset Key**.
- **The Site Login's user name is masked only as a whole word in its own case** (in errors, logs and traces), in rows, `read` values and file names only when longer than 3 characters, and it no longer stops a screenshot or PDF of a page that shows it. In 0.1.0 it was masked like the password, in any case and inside other words: a user name such as `ops` cut rows apart (`Workshops`), and a page saying "Signed in as ops" could not be captured.
- **Max Seconds** may be up to 600 (was 300), and a browser step's `timeoutMs` up to 300000 (was 120000).
- **Messages**: a step list that does not parse reads `invalid steps: …` (was `invalid script: …`); a blocked request names its method, host and path and where to allow it; a site the browser cannot reach and a value a field refuses are said in plain words (the latter is `policy_violation`); `locked_out` says "this account"; guidance is shorter and fits its cause.
- **The RPA Browser credential is no longer marked required** on the node: desktop steps run without it. A browser operation without it fails with `This operation runs in a browser: attach an RPA Browser credential.`
- **The RPA Site Login's Forms It May Submit and Requests That Only Read take no expression**, as its sites and pages do.
- **The compose stack** runs n8n 2.45.3 (0.1.0: 2.41.0), builds the package in a `node:26-alpine` stage, runs Mailpit 1.32 with its mail in the `mailpit_data` volume, and sets `N8N_WEBHOOK_URL` (n8n 2.45 warns that `WEBHOOK_URL` is deprecated). Its project name (`COMPOSE_PROJECT_NAME`) and every published port (`RPA_N8N_PORT`, `RPA_SANDBOX_PORT`, `RPA_MAILPIT_PORT`, `RPA_BROWSER_PORT`) can be set in `.env`, n8n's form and approval-link address follows `RPA_N8N_PORT`, and the images it builds are named after the project, so a second copy runs beside the first. `RPA_N8N_PUBLIC_URL` and `RPA_N8N_BIND_ADDRESS` (unset by default) let another machine, such as the Windows machine's recorder, open n8n's forms; with a bind address, the setup command says that n8n no longer answers on `localhost`. It mounts the `exports` folder as n8n's `/home/node/.n8n-files`, where **Write File to Disk** may write.
- **The sample site** (repository only) can send its sign-in code by email: with **Sign-in MFA** at **Code by email** on its admin page, every account gets a code page whose **Send me the code** mails a code to the account's own address, through Mailpit in the compose stack (`PORTAL_SMTP`). A new sample, `docs/samples/sandbox-email-code.steps.json`, takes that code from template 6.
- The README and the guides are rewritten: who it is for, how to install each part, a quick start, and the ways in (a browser bot, a desktop bot, a bot you already have, a coding agent); the reference moved to `docs/reference/`.

### Fixed

- **A rejected password is `login_failed`** without a `detect` step: when the site sends the password page back, the step fails and the login breaker opens. In 0.1.0 the run passed the sign-in and failed later as drift, and AI Repair then tried to repair it.
- **Import Steps drops a recorded password from fields named in other languages** (Kennwort, contraseña, mot de passe, パスワード and more) and from a field named `pass`. Passenger, passport, compass and bypass fields are no longer taken for password fields.
- **A `paginate` whose body holds a `submit` or a `download`** takes no `{{var.name}}` in its own `when`, `expect` or `next`: they decide how often the write runs.
- **A UiPath browser bot that downloads a file** can be approved: the import form asks about the file it downloads. A generated workflow keeps **Allow Private Network** when the import had it on.
- **The approval emails say that the evidence and the change list are as reported by the run**; Sign Steps recomputes the safety flags from the steps.
- **Allow Unsigned Writes** and the README say what the switch hands over: unsigned steps may sign in, so whoever can set the steps drives the Site Login.

### Security

- **Sign Steps signs only where approval happens**: in the import form's executions at its production address and in **RPA: 3 Approve steps** called as a sub-workflow. In a test run (the editor, a form's test address, the MCP's `test_workflow`), a retry, an evaluation or a schedule it signs nothing and says so; **Check Only** still answers.
- **Sign Steps never signs in a workflow the n8n MCP can see** (**Available in MCP** on), whatever the mode. Templates 2, 3 and 5 come with Available in MCP off, and the setup command writes it on each form it makes or updates. These are tripwires, not walls: [Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#agents-and-the-n8n-mcp) says what they cover.
- **A mail for every signed version**: RPA: 3 Approve steps says it in the confirmation it sends its approver, and RPA: 5 Import a bot sends one from **Notify approvers** to the Approver Allowlist (that node comes turned off: pick an SMTP credential on it and turn it on).
- **Sign Steps refuses steps imported with another RPA Site Login than its own** (Import Steps names the Site Login on each browser item), and template 3's approval email says which Site Login it signs for.
- **In a workflow the MCP can run, Import Steps opens a private address only on a site the person named**: the Site Login's sites, or without one **Also Allow These Sites**, never on the start URL a request sends alone.
- **CDP: the engine asks for the browser's address itself**: it follows no redirect, sends the token only to the configured host and port, and connects over `wss://` when the Endpoint URL is `https://`, whatever host or scheme the answer names. In 0.1.0 Playwright's own discovery followed redirects and used the address the answer named.
- **The RPA Browser credential's Mode, Connection Line, Endpoint URL, Token, Certificate Fingerprint and Private Network Endpoint take no expression**, so item data cannot choose where the token goes.
- **Azure's host address 168.63.129.16 counts as a private address.**
- **Traces drop more**: every header or form field whose name holds token, api key, secret, session, csrf, auth or password, the bodies of every write (sent and received), values under JSON keys of those names, and the values of URL parameters such as `token`, `sid` and `;jsessionid=`, also escaped in a script. A try's trace drops the body of every file the browser downloaded.
- **The Windows installer sets the data folder's access rules through handles**, so a link planted in that folder is not followed.
- **Release checks**: the attestation commands in the docs name the signing workflow and the tag (`--signer-workflow`, `--source-ref`); npm gets the tarball of a build-only job, compared with the test job's, under a dist-tag for every publish; CI refuses a workflow action not pinned by a full commit SHA; the Windows build restores NuGet packages from lock files.
- **Template 3's approval emails show step and page text as text.** n8n's send-and-wait email turns `&lt;`, `&gt;`, `&amp;` and quotes back into characters, so a name, a step, a value, the evidence or the change list holding markup could show in 0.1.0's approval email as a link or an image. Template 3 now writes `<`, `>` and `&` in that text as `‹`, `›` and `＆`, and an address in step text is not a link. Sign Steps still checked what it signed. Import template 3 again after the upgrade.
- **RPA: 5 Import a bot** refuses an address that carries values (anything after `?`) before anything is read: n8n fills a form's fields from its address.
- A secret variable's value is masked in screenshots, and a screenshot or PDF of a page that shows one is refused.
- A sign-in judges a login form by its own action, and a refusal names the address to list under **Pages Where the Password May Be Typed**.
- With Basic Auth on the import form, the form's pages after the first are not behind the password: anyone who has a page's address can open and submit it.
- The RPA Secret Variables credential is not bound to the signed steps: share it only with people who may approve imports ([Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#secret-variables)).
- Desktop AI repair sends what the app's windows show to the chat model's provider: the UI Automation text and, unless **Show the Model Screenshots** is off, screenshots. Ordinary app data, such as grid values, is not masked. Text the runner cannot read (inside an image, or in a control drawn by hand) is not covered ([Desktop runs](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/security.md#desktop-runs)).

### Upgrading from 0.1.0

Nothing stored is renamed: the node type `playwright`, the four 0.1.0 credential types and their fields, the Data Tables
`playwright_steps` and `playwright_runs`, and the signatures of approved browser steps are read as before. In this order:

1. **Before you upgrade, answer every approval email that is still open**: approve or reject it in **RPA: 3 Approve
   steps**. The 0.1.0 compose stack's Mailpit keeps no mail, so the upgrade deletes open approval emails. An approval
   answered after the upgrade is still signed, but one whose email is gone can only expire (after `approvalTimeoutHours`
   in template 3's **Settings**, 72 by default), and until then the data feed reports a changed site instead of
   repairing it. From this version on, Mailpit keeps its mail in the `mailpit_data` volume.
2. **Upgrade the node and the browser together.** On the compose stack: keep `.env`, update the repository, and run
   `docker compose up --build -d`. This moves n8n to 2.45.3 (from 2.41.0), builds the browser of this version and moves
   Mailpit to 1.32. Your workflows, credentials, Data Tables and login breakers are kept. Sign in to n8n again
   afterwards. Elsewhere, use the image `rpa-browser:0.2.0`: the gate's TLS, token file and listen address need it.
3. **Your 0.1.0 workflows keep running.** Their RPA nodes stay at version 1 with their credentials, signed bots keep
   running on their schedule, and `playwright_runs` keeps its columns. A new RPA node is version 2. These changes
   refuse what 0.1.0 allowed; check each one that applies to you:
   - **RPA Site Login fields take no expression**: a Site Login whose **Forms It May Submit** or **Requests That Only
     Read** is set with an expression stops runs with a configuration error that names the field. Type the lists in.
   - **RPA Browser fields take no expression**: Mode, Connection Line, Endpoint URL, Token, Certificate Fingerprint
     and Private Network Endpoint set with an expression stop runs with a configuration error that names the field.
     Type each value in the credential.
   - **A CDP browser must answer on the host in Endpoint URL**: the engine follows no redirect and sends the token to
     no other host, so a CDP service whose address answer names another host, or redirects, now fails
     `browser_unavailable` and says which. Put the address it names (its `wss://` address) in **Endpoint URL**.
   - **A TOTP Secret is checked**: one with a character outside base32, or shorter than 16 characters, stops a run
     whose steps make a code from it, before the browser opens, as a configuration error. Put the authenticator's key
     (or its `otpauth://totp/` link) in the Site Login's **TOTP Secret**. A code made from it that the site refuses
     now opens the login breaker, as a wrong password does.
   - **Sign Steps signs only in the approval paths**: in the import form's executions at its production address and
     in **RPA: 3 Approve steps** called as a sub-workflow, and never in a workflow with **Available in MCP** on. A
     Sign Steps node that signed in a test run, on a schedule or in another workflow now answers with a configuration
     error and signs nothing. Approve on the import form or by email through template 3, and keep Available in MCP off
     on the workflows that sign.
   - **Private addresses in a workflow the MCP can run**: there (the agent entry's `try` and `approve`, and any
     workflow with Available in MCP on), Import Steps opens a private address only on a site the person named: the
     Site Login's sites, or without one **Also Allow These Sites**. A start URL on your own network that came only with
     the request is refused. Put the site on the Site Login, or in Also Allow These Sites on that node, and leave
     **Allow Private Network** on there.
4. **A login breaker that opened in 0.1.0** still stops every account of that Site Login after the upgrade, even with
   the credential corrected: 0.1.0 kept it under the Site Login alone. Its message says so (`before the upgrade`).
   Type a new value in **Options → Login Breaker Reset Key** on the node to let the next run log in.
5. **Bots made by 0.1.0's import have no sign-in check.** In 0.1.0 a wrong password failed later, as a changed site.
   Now it fails `login_failed` at the sign-in and opens the breaker.
6. **Import templates 2 and 3 again, together**, as new workflows. Template 3 has the security fix above and shows each step as
   a sentence. The 0.1.0 template 3 keeps working, so nothing reminds you. In the new template 3, pick what its
   **Set once** note names: the SMTP credential on its email nodes, and on its RPA nodes the same RPA Step Signing and
   RPA Site Login your data feed uses. Point **Approve steps** in your data feed at the new template 3, then unpublish
   the 0.1.0 templates 3 and 2. Import the two together: the new template 3 marks an approval it could not sign
   `failed`, and only the new template 2 reads that row. A 0.1.0 template 2 never sees it, and repairs (and pays for)
   the same steps again on every run.
   Template 1 is gone: the templates create the Data Tables themselves, and use your 0.1.0 tables as they are.
7. **Set up the import form with the setup command**, or import template 5 again. The command uses your project's
   **RPA Step Signing** credential whatever its name (0.1.0 had n8n name it `RPA Step Signing account`), so your
   bots still fit the form; it names the credential in its last lines. With several, it asks which one, or takes
   `--signing-key "<its name>"`. It reuses your **RPA Browser** the same way.
8. **The 0.1.0 form**: with 0.1.0's **RPA: 5 Import a bot** in your project, the command says that RPA 0.1.0 made
   it, lists what was changed in it by hand since, and asks `Update this form to this version? (y/N)`. `y` keeps
   its address, title, the credentials picked on its nodes, Allow Private Network and the workflow on Approve steps,
   and its new **Sign steps** signs with your key for the Site Login on **Import steps**. Its sign-in becomes n8n's
   sign-in; add `--form-login basic` to keep its Basic Auth login. Imports are then approved on the form; its sticky
   **Approval by email** says how to send them to template 3 instead. Without a terminal it asks nothing and changes
   nothing. An archived workflow is not counted.
9. **Queue mode**: on a version 2 node, turn on **Share Login Breaker Across Workers (RPA Redis)** before you can pick
   RPA Redis. Version 1 nodes keep their RPA Redis credential.
10. **Workflows the import form makes** write their run log to the `playwright_runs` table you have. A table made by
    0.1.0 has no `account` column, so that value is not logged there; when n8n does not report the table's columns,
    only the 0.1.0 columns are written, so the row is never refused
    ([Data Tables](https://github.com/jb-n8n/n8n-nodes-rpa/blob/main/docs/reference/templates.md#data-tables)).

## 0.1.0 (2026-10-28)

First public release: the node `n8n-nodes-rpa` 0.1.0 on npm (the same tarball is attached to the GitHub Release, with
a build attestation) and the image `ghcr.io/jb-n8n/rpa-browser:0.1.0` (Playwright 1.63.0).

### The node

- **Quick operations**: Screenshot, Get Page, Save as PDF, Extract Data (table or list), Fill and Submit Form, Download
  File. A URL and one or two fields; GET only, except the form's own submit.
- **Run Steps**: a JSON list of browser steps for sites behind a login, with a Site Login credential (username, password,
  TOTP) whose secrets reach the page only through a sign-in step and are masked everywhere. Optional AI Repair: when
  the steps stop matching the site, a chat model finds the data in the same browser, the engine compiles its actions
  into new steps and proves them in a fresh browser with no model and no writes. The repaired steps carry the proof
  run's trace for the reviewer.
- **Sign Steps**: signs approved steps with an HMAC key; Run Steps refuses unsigned or edited steps by default.
- **Import Steps**: turns a Chrome Recorder export, Playwright code or a UiPath project into steps for approval. Typed
  passwords are never imported, imports never write, and what passes a fresh-browser replay comes out on Repaired
  Steps for Sign Steps. A UiPath import also returns the rest of the bot as an n8n workflow file, in which each browser
  sequence has AI Repair on and sends its repairs to approval.
  - An imported sign-in keeps a "Stay signed in?" answer (No, Yes or "Don't show this again") in the login block, and a
    code typed from a UiPath TOTP activity becomes the sign-in's code (the Site Login's authenticator types a fresh one).
  - With an Expected File, a dialog's confirming click (Continue, OK, Save) that ends the recording after the export
    click, with no address change or URL check between them, becomes the download.
- **Two-page sign-ins**: `signIn.next` for identity-first sign-ins (email, Next, password, as Microsoft Entra and Okta
  do); the agent and the importers build it. A rejected username is `login_failed` when the site sends the username
  page back; an inline error on the same page times out as drift, and AI repair is not attempted once the username was
  typed.
- **Self-healing downloads**: download steps can declare file checks (name, type, columns, rows), enforced on every run;
  AI repair of steps that download one checked file; **Expected File** for a first run; the file's facts as evidence in
  the review and checked by Sign Steps.
  - File checks find the header in the first 10 non-empty rows, and the CSV delimiter is the one with consistent
    per-line counts (semicolon files with decimal commas work).
  - A repair keeps the click of a failed download trigger that opened a dialog (for example an Export → format popup),
    shown in the change list as "Open <trigger>". When the agent itself tries a download on such a control and the
    click opens a dialog without a file, the click is kept as a successful click before the agent's dialog steps.
  - Downloads refuse a Chrome DevTools Protocol (CDP) browser connection up front with a configuration error: CDP
    cannot read downloaded files.
- **Requests That Only Read** on the Site Login: POSTs that only read (for example an OData `$batch` or a report
  screen's postback) pass in every run, are never counted as writes, and are listed in the review evidence.
- **Repairs**: typed filter values that equal one run variable compile to `{{var.*}}`, and the agent's prompt carries the
  run's variable names and masked values. Repairs no longer propose `#id` fallbacks on generated ids (SAP, UI5, React,
  Ember, hex salts) or `href` fallbacks carrying a session segment. A repair fills each field once. The agent sees what
  a field already holds, but never a value on a login page or in a credential-class field. Proofs open the work's entry
  page with the reused session, so sites that keep window state on the server (such as SAP GUI for HTML) prove.
- **Approval**: the approval text renders every value on one line and quotes values that could fake a clause. A pending
  Repaired steps item with an unsafe value, or a download step with no checks (shown as `checks: no checks`), is refused at Sign
  Steps once and must be produced again. When "RPA: 3 Approve steps" activates a version, older `active` rows of the
  same name become `superseded`.
- **Queue mode**: with several n8n workers, an **RPA Redis** credential on Run Steps shares the login breaker and the
  run lock between them; a lock left by a worker that died frees itself. In queue mode, Run Steps with a Site Login
  and no Redis credential is a configuration error.
- **Browser service**: runs wait up to 60 s for a free browser session, then fail `browser_unavailable` with "no free
  browser session"; the credential test passes when every session is busy. With Slow Motion on, a live view shows the
  running step in Browser Server mode too.
- **Step schema**: a JSON Schema of the step document (`dist/schema/steps.schema.json`) for editor autocomplete.
- **Templates**: Hello world, "RPA: 0 Connection check" (proves the browser reaches your site), the self-healing data
  feed (create tables, the feed, approve repaired steps) and "RPA: 5 Import a bot" (a form in front of Import Steps,
  with approval through "RPA: 3 Approve steps").
- **Safety**: a per-run site allowlist, checked on every redirect hop before the browser sends it, private networks
  blocked by default, writes only where steps declare them, a login breaker and a run lock per Site Login, scrubbed
  browser traces.
- **Browser connections**: a browser server over the Playwright protocol (such as Browserless or the `rpa-browser`
  image), Chrome DevTools Protocol, or a local browser for development. Slow Motion for live views and debugging.

### The browser service

- **The `rpa-browser` image**: Playwright's run-server behind a token gate, with a supervisor under tini. A session
  limit per replica (`503` busy), `/healthz`, Prometheus metrics on port 9464, drain on stop, and optional ECS task
  protection and CloudWatch EMF metrics. Published to GHCR for linux/amd64 and linux/arm64 with a build attestation.
- **Helm chart** `deploy/helm/rpa-browser` (KEDA, CPU or fixed scaling; NetworkPolicy; optional Cilium FQDN policy) and
  **Terraform modules** `k8s-browser` and `aws-ecs-browser`, with eks-attach, ecs-attach and EKS-managed
  (`terraform-aws-n8n`) examples. The token never enters Terraform state.
- `deploy/scripts/configure-n8n.mjs` creates the RPA Browser credential and imports the templates through n8n's public
  API; runbooks for Kubernetes and Amazon ECS in `docs/deploy/`.

### Sandbox (repository only, not in the package)

- The sandbox site gained an SAP look-alike (a classic web GUI and a Fiori list report), a realistic mode with an SAP
  logon, SAP GUI for HTML and an OpenUI5 Fiori app, single sign-on with MFA in front of it (`SANDBOX_SAP_LOGIN=sso`),
  and an identity-first mode (`SANDBOX_SAP_LOGIN=sso2`, with an optional "Stay signed in?" page, `IDP_KMSI`), with an
  onboarding runbook in `docs/onboarding/`.
