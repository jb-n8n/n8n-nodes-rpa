# n8n operator reference

**For:** whoever runs n8n with the RPA node. **What:** installing and upgrading the node, the setup command, where the
browser runs and how it is guarded, queue mode, the line of work in RPA Queue, and the n8n settings that matter.

**Contents:** [Install the node](#install-the-node) · [The setup command](#the-setup-command) · [Upgrade the node](#upgrade-the-node) ·
[Where the browser runs](#where-the-browser-runs) · [Queue mode](#queue-mode) · [The line in RPA Queue](#the-line-in-rpa-queue) ·
[Login breaker and run lock](#login-breaker-and-run-lock) ·
[Other settings](#other-settings)

## Install the node

- **From n8n**: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. n8n must allow unverified community
  packages. This one cannot be verified, because it depends on `playwright-core`. It runs on self-hosted n8n only.
- **In an image**: `docker/n8n.Dockerfile` installs the package next to n8n so it is there before n8n starts, from the
  source or from a release tarball (`--build-arg RPA_PACKAGE=release --build-context rpa-release=<directory holding the tarball>`).
  Loading needs `N8N_COMMUNITY_PACKAGES_ENABLED=true`. In n8n 2, `N8N_UNVERIFIED_PACKAGES_ENABLED=false` only stops
  installs from **Settings → Community nodes**. n8n 3 changes that, so check it before upgrading.
- **From the GitHub Release**: each release carries the npm tarball `n8n-nodes-rpa-<version>.tgz`, with a build
  attestation and its SHA-256. Check it and install it into n8n's nodes folder as the user n8n runs as, then restart n8n:

  ```sh
  v=0.4.0
  gh release download "v$v" --repo jb-n8n/n8n-nodes-rpa --pattern "n8n-nodes-rpa-$v.tgz*"
  gh attestation verify "n8n-nodes-rpa-$v.tgz" --repo jb-n8n/n8n-nodes-rpa \
    --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/publish.yml --source-ref "refs/tags/v$v"
  sha256sum -c "n8n-nodes-rpa-$v.tgz.sha256"   # macOS: shasum -a 256 -c
  npm install --prefix ~/.n8n/nodes --omit=peer --ignore-scripts "./n8n-nodes-rpa-$v.tgz"
  ```

  With `--signer-workflow` and `--source-ref`, `gh` accepts only an attestation that the repository's publish
  workflow made for that version's tag, not one from another workflow or branch of the repository. `--omit=peer` keeps
  n8n's own `n8n-workflow`. n8n does not list a package installed this way under **Settings →
  Community nodes**. In queue mode, install it on the main instance, every worker and every webhook processor, or use
  the image.
- **Check what you install**: each version on npm has a provenance statement that names the repository, workflow and
  commit that built it (`npm view n8n-nodes-rpa@<version> dist.attestations`; `npm audit signatures` checks the
  signatures and counts the verified attestations of what is installed). The package's only runtime dependencies are
  `playwright-core`, `fflate` and `redis`, at exact versions.

## The setup command

`npx n8n-nodes-rpa setup` sets up n8n for importing a bot, in one project. It makes and publishes the import form
**RPA: Import and approve a bot**, which opens with your n8n sign-in, and makes a key pair: **RPA Step Signing** holds
its private key and is on **Sign steps** only; **RPA Step Verification** holds its public key, which the workflows the
form hands over check approvals with and which cannot approve. It also makes **RPA: Approved steps** and **RPA: Coding
agent access** when the project has none. The approver goes on **Sign steps → Approver Allowlist**: the n8n owner (with
an API key, the key's owner), or `--approver <email>`. `--form-login basic` gives the form a user name and password,
printed once, for approvers with no n8n account. The command prints what it made, what to do next, and the form's
address last; `--verbose` prints every step, and `npx n8n-nodes-rpa setup --help` lists every option: first those
most installs use, with an example line for each kind of install, then the one-off tasks, then the rest.

**Where it runs.** Where n8n runs, as n8n's user, it uses n8n's own command line and needs no API key. In the compose
stack: `docker compose exec n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`. On this way
the command waits about 30 s at its end when it published something, because a running n8n takes up what its command
line published on its own cycle. Anywhere else, or with `--api-key`, it uses n8n's public API and an API key
([below](#no-shell-on-n8ns-machine-with-an-api-key)).

**Run it again at any time.** It reuses what your project owns, fills only what is empty on the form it finds (a
credential slot, **Allow Private Network**) and never replaces what is set: it says what to set by hand instead. After an
upgrade it offers to bring the form up to date (`Update this form to this version? (y/N)`). It uses your project's
RPA Step Signing and RPA Browser whatever their names; with several, it asks at a terminal, or takes `--signing-key
"<its name>"`. A signing key it finds is kept. `--replace-signing-key` makes a key pair in its place, for two cases only: a key
that is lost, and a shared key of release 0.2, which no longer signs
([If the signing key is lost or changed](security.md#if-the-signing-key-is-lost-or-changed)). To
rotate a key pair, use the `keys` commands: [Rotate the signing key](security.md#rotate-the-signing-key). There is no
copy of the private key to keep: n8n's own backup protects it ([Backup and restore](backup-and-restore.md#the-signing-key-pair-and-the-instance-policy)).

**Browser bots.** `--browser-url <ws-url>`, with the browser service's token in `RPA_BROWSER_TOKEN`, makes **RPA
Browser** and picks it on **Import steps** ([Where the browser runs](#where-the-browser-runs)). An RPA Browser your
project has keeps its address and token (with an API key, at a terminal, it asks whether to replace those two, and
tests the new ones first). Without `RPA_BROWSER_TOKEN`, the project's RPA Browser is used as it is; a project
with none stops with what is missing. `--sample-site` makes the compose stack's sample Site Login. For your own site,
make its **RPA Site Login** in n8n first and add `--site-login "<its name>"`, with `--new-workflow` for a form of its
own beside the first. `--allow-private-network` turns on **Allow Private Network** on **Import steps**.
`--browser-fingerprint <sha256>` writes the browser certificate's SHA-256 fingerprint into **Certificate Fingerprint
(SHA-256)**, for a `wss://` address whose certificate n8n does not trust by its CA. It takes 64 hexadecimal
characters, with or without colons, and needs `RPA_BROWSER_TOKEN` too.

**RPA Control, for Windows machines: `--control`.** `setup --control <url> --control-key-file <file>`
makes the **RPA Control** credential from RPA Control's address and the client key in the file (`control key create`
made it: [RPA Control install](../install/rpa-control.md)); `--control-ca-file <file>` adds the
certificate of the authority that made RPA Control's certificate, when n8n does not trust it already. The key never
goes in a flag: one there is refused before anything is sent. The credential stores the key with that address
(`rpa_ck_…@host`) and sends it nowhere else. Then it tests the credential and says
`RPA Control is connected (credential "RPA Control" (id …)). The test said: …`, or that it is not connected yet, with
the reason. A credential your project has is kept as it is, and the command says so: `Your project has the RPA Control
credential "<its name>" (id …): it was kept as it is, so <address> and the key in --control-key-file were not used. To
use them, change its RPA Control URL and Client Key in n8n.` It puts
RPA Control on **Import steps** of the import form, in the slot "only passed on to the workflow file", where that slot
is empty: the workflow the form hands over then runs each desktop bot **Through RPA Control**, with no RPA Desktop
Runner. `--control-pool <name>` gives the pool your client key was made for: it goes in **Options → Pool Name for the
Workflow File**, only where that is empty, and the handed-over bots run on a free machine of that pool. Without it,
**Pool Name** is left for you to fill in on that workflow's **Run steps**. The closing lines say which of these the
form does ([Templates](templates.md#rpa-import-and-approve-a-bot)).

**RPA Queue, for work queues: `--queue`.** `setup --queue <url>` makes the **RPA Queue** credential, which the RPA
Queue Trigger and the work queue nodes read. The client key comes from
`queue-key` in the RPA Queue container, or on Amazon ECS from `control key create --queues` through RPA Queue's admin
listener ([RPA Queue on Amazon ECS](../install/rpa-queue-ecs.md#5-make-a-queue-key)). It reaches the command in the
environment variable `RPA_QUEUE_KEY` or in a file for `--queue-key-file <file>`, never in a flag. Give it in one of the two: both, or neither, is refused with one
sentence before anything is sent. `--queue-ca-file <file>` adds the certificate of the authority that made RPA Queue's
certificate, when n8n does not trust it already. The credential stores the key with that address (`rpa_ck_…@host`) and
sends it nowhere else. Then the command tests it and says
`RPA Queue is connected (credential "RPA Queue" (id …)). The test said: …`, or that it is not connected yet, with the
reason. When the address is RPA Control's, the reason says so ([Errors](errors.md#the-rpa-queue-credentials-test)).
A credential your project has is kept as it is, and the command says so, as for RPA Control. With only `--url`,
`--api-key`, `--no-api-key`, `--allow-http`, `--project-id`, `--reuse-project-credentials` or `--verbose` beside it,
`--queue` does only this: no form, no key pair and no workflow. With `--control`, `--browser-url` or another option, the
whole setup runs and makes the RPA Queue credential too. In a compose stack with RPA Queue as the service `rpa-queue`,
the key goes straight from `queue-key` into the command's environment
([RPA Queue: install](../install/rpa-queue.md#2-make-a-queue-and-connect-n8n)). A new queue names what it feeds, here
the browser service, and the first queue that feeds it gives the most runs at once, here the stack's four browser
sessions:

```sh
RPA_QUEUE_KEY="$(docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4)" docker compose exec -e RPA_QUEUE_KEY n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem
```

**One Windows machine n8n connects to: `--windows`.** At a terminal it asks for that machine's **Connection Line**
(`Paste the Connection Line, which starts with rpa-runner:// (not shown), or press Enter to skip:`), makes **RPA Desktop
Runner**, picks it on **Import steps** and tests the machine. The last lines say `The Windows machine is connected.`, or
`The Windows machine is not connected yet.` with the reason and what to do. A line for another machine asks
`Is the line for <address>:8765 another Windows machine (a), or a new line for "RPA Desktop Runner" (s)? Enter changes
nothing:`; `a` makes a credential of its own, `RPA Desktop Runner (<address>)`. Without `--windows` it picks your
project's only RPA Desktop Runner, or the one `--desktop-runner "<its name>"` names
([Windows guide, Connect n8n](../install/windows.md#6-connect-n8n)).

**Alerts.** `setup --alerts <address>` runs on its own and sets up only **RPA: Operations**
([RPA: Operations](templates.md#rpa-operations)).

### No shell on n8n's machine: with an API key

Where you cannot run a command as n8n's user on n8n's machine, run `npx n8n-nodes-rpa@<version> setup --url <n8n address>`
(Node.js 22.12 or later) anywhere, with the version of the RPA node in your n8n (**Settings → Community nodes**) in place
of `<version>`: without one, npx runs whatever version npm has as the latest. It uses n8n's public API and asks for an
API key. `--api-key` takes this way also
where the other would work, and `--no-api-key` refuses it. Away from n8n's machine, such as on a Mac, it always takes
this way.

1. In n8n, make an API key: **Settings → n8n API → Create API key**. Leave **Scopes** on **All**, and set
   **Expiration** to **7 days**, the shortest in its list. The stricter way: under **Scopes**, choose **Custom** and
   tick only `workflow:create`, `workflow:read`, `workflow:update`, `workflow:delete`, `workflow:list`, `workflow:activate`, `credential:create`, `credential:read`, `credential:update`, `credential:delete`, `credential:list` and `user:read`.
2. Run the command and paste the key when it asks `n8n API key (not shown):`.
3. Revoke the key when the command is done: **Settings → n8n API**, the key's **⋯**, **Revoke**. Its last lines say so.

This way, n8n tests the RPA Desktop Runner, and the last lines say whether the Windows machine is connected, as above.
A new line for a credential you have is tested first, in a credential of its own that the command deletes again: it
replaces the old line only when n8n's test reaches the machine.

## Upgrade the node

Install the new version as above, then run `npx n8n-nodes-rpa setup` once with the options you set it up with, but
`--alerts`, which runs on its own, with only `--url`, `--api-key`, `--no-api-key`, `--allow-http`, `--project-id` and
`--verbose`. The run without it looks at every shipped workflow your project has: the import form, **RPA: Coding agent
access**, **RPA: Approved steps**, **RPA: Approve by email**, **RPA: One-time sign-in code**, **RPA: Operations** and the
examples (with `--profile enterprise`, those of both its projects). It finds each one by the version stamp the RPA nodes
carry, or by its name. One of this version is left as it is. **RPA: Coding agent access** gets this version's template
on every run. Any other workflow of another version, or without a stamp, is not one this version made, so the command
cannot tell what was changed in it. It names the nodes that differ from this version's template and asks before it
updates it. Without a terminal it does not ask and keeps that workflow as it is. An update keeps each workflow's name,
id, settings and credentials, and what its **Set once** note has you set. On a **Run steps** with **Steps From** →
**An Approved Bot** it keeps the workflow picked and the bot's name. The update copies no key. Whatever it could not
keep, it names in a `Note:` line. It makes the import form, **RPA: Coding agent access** and **RPA: Approved steps**
when the project has none ([Templates](templates.md#rpa-approved-steps)), and adds no other workflow.

## Where the browser runs

The node does not ship a browser. The **RPA Browser** credential says where Chromium runs, and the node talks to it
over the Playwright protocol. So the browser server is a Playwright server, and its Playwright version must match the
node's (1.63).

| Where | Use it for | Endpoint URL |
|---|---|---|
| Compose stack (`docker-compose.yml`) | Trying it out, and the reference setup | `ws://browser:3000/` (Private Network Endpoint on, token required) |
| The `rpa-browser` image with `docker run` | One machine without compose | `ws://127.0.0.1:3000/` and the token |
| A Windows machine n8n connects to directly, with the [Windows package](../install/windows.md) installed with `-WithBrowser` | Bots that run on that machine. Not on a machine that dials out to RPA Control: the installer refuses `-WithBrowser` there, as n8n reaches only the runner through RPA Control | the browser's **Connection Line** |
| Kubernetes or Amazon ECS (`deploy/`: [Kubernetes](../deploy/kubernetes.md), [Amazon ECS](../deploy/aws-ecs.md)) | Production at scale, next to n8n in queue mode | `wss://rpa-browser.<namespace>.svc.cluster.local:3000/` or `wss://<internal load balancer>:3000/` with the gate's certificate, `ws://` and the same address without |
| A hosted Playwright endpoint such as Browserless | Production without running a browser | `wss://...`, token in the Token field |
| A browser server with its own certificate | A server on another machine over TLS | `wss://<host>:<port>/`, token, and **Certificate Fingerprint (SHA-256)** |
| Local Browser | Development only | none. Run `npx playwright install chromium` |
| Chrome DevTools Protocol | Vendors that only speak CDP. Lower fidelity, and downloads are refused | `wss://...` or `https://...` |

**If n8n cannot connect**, start the compose stack's browser with `docker compose up -d browser`, or on a Windows
machine run `rpa status` there, in an administrator PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" status`.

**Which addresses are accepted.** `ws://` only for loopback (`127.0.0.1`, `localhost`, `[::1]`), or for a host on a
private network when **Private Network Endpoint** is on and a token is set. Every other endpoint must be `wss://` (or
`https://` in CDP mode). The node does not require a token there, but a server reachable from other machines needs
one: put it in the Token field, not in the URL. With an `https://` (or `http://`) address in CDP mode, n8n
asks it for the browser's address (`/json/version`) itself: it follows no redirect, and connects only to the host and
port of the Endpoint URL, over `wss://` when the Endpoint URL is `https://`, whatever host or scheme the answer names. An
answer that names another host is refused: put that host's `wss://` address in Endpoint URL if it is meant. Local
Browser runs with n8n's network identity and files: use it for development only.

**The compose stack.** The `browser` service runs `playwright run-server` on the container's loopback (port 3001),
behind a small gate on port 3000 that checks the token (`images/browser/gate`). No port is published on your machine:
n8n connects to `ws://browser:3000/` over the compose network. The gate accepts a connection only with
`Authorization: Bearer <BROWSER_TOKEN>` (from `.env`, see `.env.example`) and refuses launch options other than
`headless`, `timeout` and `slowMo`, and any browser but Chromium. The container runs with no Linux capabilities and
Chromium without its own sandbox, so the container is the boundary around the pages it opens. Its root file system is
read-only, as in the chart and the ECS module: Chromium, the gate and the caches write to `/tmp` only, a tmpfs that
starts empty with each container. `docker compose up -d browser` starts only the
browser, and `docker-compose.dev.yml` publishes the gate on `127.0.0.1:3000` for tools on your machine. A wrong token
fails `browser_unavailable` with `The browser server at ws://browser:3000/ refused the token. Check the Token in the RPA Browser credential.`
The service, from `docker-compose.yml`:

```yaml
  browser:
    build:
      context: images/browser
    image: ${COMPOSE_PROJECT_NAME:-n8n-rpa}/rpa-browser:local
    restart: unless-stopped
    user: pwuser
    working_dir: /home/pwuser
    security_opt: [no-new-privileges:true]
    cap_drop: [ALL]
    read_only: true
    tmpfs: [/tmp]
    mem_limit: 4g
    pids_limit: 1024
    environment:
      BROWSER_GATE_TOKEN: ${BROWSER_TOKEN:?set BROWSER_TOKEN in .env}
      BROWSER_GATE_PORT: "3000"
      BROWSER_UPSTREAM_PORT: "3001"
      XDG_CACHE_HOME: /tmp/.cache
      XDG_CONFIG_HOME: /tmp/.config
    networks: [browser]
```

The browser is not on the networks that hold Mailpit, so a page that took over the browser cannot read approval links.
The sample site (`sandbox`) can reach Mailpit, on the `sample-mail` network, to send its sign-in code mails: it is a
test-only part of the stack, so leave it out of a stack whose Mailpit or mail server holds real approval mail.
It can still reach the internet and n8n on port 5678. For production, put an egress firewall in front of the browser
that lets it reach only the sites your runs visit.

**The published image.** `ghcr.io/jb-n8n/rpa-browser:<version>` (linux/amd64 and linux/arm64, with a build
attestation: `gh attestation verify oci://ghcr.io/jb-n8n/rpa-browser:<version> --repo jb-n8n/n8n-nodes-rpa --signer-workflow jb-n8n/n8n-nodes-rpa/.github/workflows/browser-image.yml --source-ref refs/tags/browser-v<version>`). To run it without
compose: `docker run -d --name rpa-browser -p 127.0.0.1:3000:3000 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp -e XDG_CACHE_HOME=/tmp/.cache -e XDG_CONFIG_HOME=/tmp/.config -e BROWSER_GATE_TOKEN=<token> ghcr.io/jb-n8n/rpa-browser:<version>`.

**Sessions, health, metrics and stop.** The gate takes at most `BROWSER_GATE_MAX_SESSIONS` sessions (default 4, 1 to
64) and answers more with `503`. A run that gets that answer asks again about every second, for up to **Options → Wait
for a Free Browser Session** (300 s unless set, at most 600; Import Steps 60 s). Its **Max Seconds** starts once it has
a session. Still no session by then, the item fails `busy` (`no_free_session`) and nothing ran. Give the browser 1 GiB of memory per session: 4 GiB for the default 4, as the compose
stack, the Helm chart and the ECS module do. A session on a light test page used about a quarter of that, and about
0.4 of a CPU while it worked without pause ([Capacity: Browser service](capacity.md#browser-service)). The rest is
room for heavier sites, because past its limit the container is stopped and every session in it ends.

`GET /healthz` on port 3000 answers only with the health token. The gate makes a new one at each start and writes it to
`BROWSER_GATE_HEALTH_TOKEN_FILE` (default `/tmp/rpa-browser/health-token`), a file only the gate's user can read.
The image's health command, `node /opt/rpa-browser/gate/healthcheck.mjs`, reads that file, asks `/healthz` and exits 0
when the gate serves. Docker runs it as the image's health check, so `docker ps` shows the browser healthy.
To check the browser by hand, run it in the container: `docker compose exec browser node /opt/rpa-browser/gate/healthcheck.mjs`.

Prometheus metrics, counts only, are on port 9464 (`BROWSER_GATE_METRICS_PORT`) when `BROWSER_GATE_METRICS_TOKEN_FILE`
names a file with a metrics token. With TLS on, the metrics port serves HTTPS with the gate's certificate. The file holds one or two lines, each `rpa_mt_` and at least 43 base64url
characters. Two lines let you change the token without a gap. Every read sends `Authorization: Bearer <metrics token>`.
Without the file the gate opens no metrics port.

On stop the gate drains: it refuses new sessions and
waits up to `BROWSER_GATE_DRAIN_SECONDS` (600) for open ones. Docker kills a container 10 s after `docker stop` unless
you set `stop_grace_period`. On Amazon ECS, `BROWSER_GATE_ECS_PROTECTION=on` keeps a task with open sessions out of
scale-in, and `BROWSER_GATE_EMF=on` prints CloudWatch metrics (needs `BROWSER_GATE_SERVICE_NAME`).

**Requiring an instance policy.** `BROWSER_GATE_REQUIRE_POLICY=1` makes the gate refuse (`403`) a session whose n8n
process sends no instance policy hash, after the token check; `0` or unset (the default) takes it as before. The hash
is not a secret and authenticates nobody: the token does. See
[Services that require a policy](instance-policy.md#services-that-require-a-policy).

**TLS, a token file and the listen address** (image 0.2.0 or later), for a gate with nothing in front of it:
- `BROWSER_GATE_TOKEN_FILE`: a file that holds the token, at least 32 printable ASCII characters. Save it as ASCII or UTF-8.
- `BROWSER_GATE_TLS_KEY_FILE` and `BROWSER_GATE_TLS_CERT_FILE`: a PEM key and certificate, both or neither. The gate
  then serves TLS on port 3000 (n8n connects with `wss://`) and on the metrics port, with the same certificate. A
  plain-text request to either port gets no HTTP answer. The certificate may be self-signed. The gate reads both files
  when it starts, so restart it after you renew the certificate.
- `BROWSER_GATE_HOST`: the one address the session port listens on. `BROWSER_GATE_METRICS_HOST`: the metrics port's
  address (the session port's address when unset).

A connection that is not a session is closed 10 s after it opened, or with TLS on 10 s after its handshake. That
includes `/healthz`, so a health checker opens a new connection for each check. The port holds at most 256
connections. There is no limit per address and no rate limit: limit the port to n8n's address with a firewall. The
Helm chart's readiness probe and the ECS module's health check run the image's health command, which asks over HTTPS
and trusts the gate's own certificate file when TLS is on. So both work in TLS mode too.

**A server with its own certificate.** Use mode **Browser Server**, a `wss://` Endpoint URL, the token, and the
server certificate's SHA-256 fingerprint in **Certificate Fingerprint (SHA-256)**. The node then connects only to a
server that presents that certificate, and checks it before it sends the token. If that server answers with a
redirect to another host, the browser connection follows it without the token and without the fingerprint check. The fingerprint takes the place of the
issuer, host name and date checks. Without a fingerprint, the certificate must be one that n8n's Node.js process trusts:
one from an authority built into Node.js or listed in the file `NODE_EXTRA_CA_CERTS` names, not one from the operating
system's certificate store, which Node.js does not read by default. A self-signed certificate, one from an unknown
issuer, an expired one, or one whose name does not match the address fails with
`n8n does not trust the browser server's certificate. If the server uses a certificate of its own, put its SHA-256 fingerprint in Certificate Fingerprint (SHA-256) on the RPA Browser credential.`
Other failures, such as a certificate that is not yet valid, fail with the `Could not connect to the browser server`
message. Do not set `NODE_TLS_REJECT_UNAUTHORIZED=0`: it turns certificate checks off for every connection n8n makes.

**Version matching.** This package uses `playwright-core` 1.63.0, so a self-run server is
`mcr.microsoft.com/playwright:v1.63.0` with `playwright@1.63.0` (pinned in `images/browser/server/package-lock.json`).
The credential test and every run report a mismatch and name the version they need.

**Hosted endpoints and other vendors.** Any hosted endpoint that runs a Playwright 1.63 server works in mode **Browser
Server**. Vendors that only speak the Chrome DevTools Protocol connect in mode **Chrome DevTools Protocol (CDP)**. In
both, the endpoint must allow a browser-level DevTools session, which the engine uses to check redirects.

**Deploy at scale.** `deploy/` runs the same `rpa-browser` image as a scaled service next to an n8n in queue mode, so
Chromium does not run in an n8n pod or task. Each replica serves a fixed number of sessions. The service scales on
session use (ECS, or Kubernetes with KEDA and Prometheus) or on CPU, and drains open sessions on scale-in. Session use
is the sessions in use plus the runs waiting for one. The Helm chart is `deploy/helm/rpa-browser`. The Terraform modules are [`deploy/terraform/modules/k8s-browser`](../../deploy/terraform/modules/k8s-browser/README.md) and
[`deploy/terraform/modules/aws-ecs-browser`](../../deploy/terraform/modules/aws-ecs-browser/README.md), and `deploy/terraform/examples/` has examples. After `terraform apply`,
the setup command with `--browser-url` creates the RPA Browser credential through n8n's public API
([with an API key](#no-shell-on-n8ns-machine-with-an-api-key)), with `N8N_API_KEY` and `RPA_BROWSER_TOKEN` in the
environment. Then import `example-connection-check.json` and run it against your login page. `deploy/test/kind-e2e.sh` runs the chart on a throwaway kind cluster. The runbooks:
[`docs/deploy/kubernetes.md`](../deploy/kubernetes.md) and [`docs/deploy/aws-ecs.md`](../deploy/aws-ecs.md).

**Traces and Slow Motion.** The `trace` binary is a Playwright trace: open it with
`npx playwright@1.63.0 show-trace trace.zip`. The credential's **Slow Motion (ms)** waits before each browser action,
for a demo or a live view (over CDP or a Browser Server, a live view attached to the page can also show the running step). Keep it at 0 in production.

### Address checks run in n8n

The private-network block resolves host names with n8n's own resolver and checks the server address the browser
reports for each response. A remote browser behind an explicit proxy, or with its own DNS view, or a name whose answer
changes between the two lookups, can reach another address than the one n8n resolved
([Security reference](security.md#names-a-remote-browser-looks-up)). Give the browser the same DNS view as n8n and no
forward proxy, and let the browser's network reach only what runs may visit. Hosts you listed are resolved like any program on the n8n machine,
`/etc/hosts` included. Hosts allowed only because any site may load files are resolved with c-ares straight from the
DNS servers, so `/etc/hosts` is skipped and a VPN split-DNS name does not resolve: such names fail closed. List the
host (**Options → Also Allow These Sites**, the Allowed Hosts of the run) to resolve it like a listed site.

## Queue mode

- Set `EXECUTIONS_MODE=queue` on every n8n process (main and workers): the node reads it to know that a Site Login
  needs Redis. A process started as `n8n worker` counts as queue mode too.
- Attach an **RPA Redis** credential to Run Steps. First turn on **Share Login Breaker Across
  Workers (RPA Redis)**: the credential's slot shows then. The breaker and the run lock are then shared by every worker, under
  keys that start with `playwrightGuard:`. Without Redis in queue mode, Run Steps with a Site Login is a configuration
  error. A lock left by a worker that died frees itself after the run budget plus one minute.
- Give the node its own Redis ACL user: `ACL SETUSER rpa on >PASSWORD ~playwrightGuard:* +get +set +del +eval +select +ping +quit`
  (with Redis Sentinel, add `+role +wait +info`; see below). Breaker keys never expire, so avoid the `allkeys-*` eviction policies.
  Redis Cluster is not supported: Run Steps fails closed (an error item, no login). If Redis fails exactly while a trip
  is recorded, at most one more login can happen before the next failed login trips it again.

### Workers and long runs

An RPA run holds one execution slot of an n8n worker from its start to its end, also while it waits for a free browser
session or machine. These n8n settings matter for runs that last minutes.

- **Shutdown time.** A worker that is stopped (a rollout, a scale-in, a node drain) waits for its running executions
  for `N8N_GRACEFUL_SHUTDOWN_TIMEOUT` seconds, 30 by default, and then exits with them still active. A run cut off this
  way may have done part of its work. Set the timeout on the workers above the longest run you allow: its wait for a
  free session or machine plus its **Max Seconds**. On Kubernetes, set the worker pods'
  `terminationGracePeriodSeconds` above that value too, or Kubernetes ends the pod first.
  With n8n's Terraform module (`n8n-io/n8n/aws`, 0.6.0 or later), the shutdown time is its
  `n8n_graceful_shutdown_timeout` input, next to `n8n_termination_grace_period`, which must be larger (the shutdown
  time plus `n8n_prestop_sleep` must stay below it). The EKS example sets both from its variable
  `n8n_graceful_shutdown_timeout` (900 s, the grace period is that plus 60). Change them there and apply. Never add
  `N8N_GRACEFUL_SHUTDOWN_TIMEOUT` as an extra environment value and never use `kubectl set env` on the Deployment:
  n8n's chart already sets that name, and the Deployment then refuses the next apply.
- **Concurrency.** A worker runs up to 10 executions at once by default (`n8n worker --concurrency`, or
  `N8N_CONCURRENCY_PRODUCTION_LIMIT` when it is set). Workers times concurrency is how many RPA runs can be in flight.
  When that is more than the browser sessions or machines you have, the runs above it wait inside their worker's slot
  for as long as the wait option allows, and then fail `busy` with nothing written. A freed browser session goes to
  the waiting run that asks next, not to the one that waited longest.
- **More workers do not add sessions.** If your n8n adds workers when its queue grows, the new workers start more RPA
  runs, and those wait for the same sessions or machines. Bound the runs in flight with a
  [work queue](../guides/long-work.md), with its limit on runs at once at or below the sessions or machines you have,
  and let the browser service scale on its own figure ([Kubernetes](../deploy/kubernetes.md), [Amazon ECS](../deploy/aws-ecs.md)).
  The steps for a browser service or machines at a fixed size:
  [When n8n scales and the browser service or the machines do not](../guides/scaling.md#when-n8n-scales-and-the-browser-service-or-the-machines-do-not).
- **Execution timeout.** If you set `EXECUTIONS_TIMEOUT`, keep it above the same longest run. n8n cancels an execution
  that passes it.

### Redis Sentinel

For a Redis that fails over, set the RPA Redis credential's **Connection Type** to **Redis Sentinel**:

- **Sentinels**: every sentinel as `host:port`, separated by commas, for example
  `sentinel-1:26379, sentinel-2:26379, sentinel-3:26379` (26379 when the port is left out, IPv6 in brackets, at most
  16). List every sentinel: each run asks all of them at once and uses a master only when more than half of the listed
  sentinels (each counted once) name the same host and port. A list of one sentinel is its own majority, and gives up
  the protection below.
- **Master Name**: the name in the sentinels' `sentinel monitor` line, for example `mymaster`.
- **Allowed Master Hosts** (optional): the Redis password goes to whatever server the sentinels name as the master, so
  list the hosts that may be (host names or IP addresses, separated by commas, compared without case) to refuse any
  other before anything is sent to it. Empty: any host the sentinels name.
- **User**, **Password** and **Database Number** are for the Redis servers, as with a single server. **Sentinel User**
  and **Sentinel Password** are the sentinels' own (their `requirepass` or ACL user); leave them empty when the
  sentinels have none.
- **SSL** applies to the sentinels and the servers. **Disable TLS Verification** covers the Redis servers only,
  **Disable Sentinel TLS Verification** the sentinels only; neither turns the other on. Keep the sentinels' one off:
  whoever can stand in for a sentinel decides where the Redis password goes.
- **Allow Writes Without a Replica** (off by default): see below.
- **Test** names the master the sentinels agree on and how many replicas it has. It warns, without failing, when no
  replica is connected and when the master does not enforce `min-replicas-to-write` (read from `INFO replication`).

**How a run uses it.** Each Run Steps item asks the sentinels, connects to the master the majority names and checks
with `ROLE` that it is the master. Asking the sentinels takes at most the connect timeout (5 s) plus the command
timeout (5 s), whatever they do, and so does connecting to the master. Reads and writes go to the master only, on one connection, without reconnecting.

**What a write needs.** A write that opens a breaker, takes the run lock, counts a sign-in or records a failed repair
returns only after `WAIT` shows that one replica had it (within 2 s). That makes losing it in a failover unlikely, not
impossible: with several replicas, the sentinels may promote one that had not received it yet, and a replica without
persistence that restarts loses what it had. A master with no replica connected confirms nothing: the write fails, the
run lock is given back, and the run stops with an error item and no login, until a replica is back. That is the state
an old master is in right after a failover, and what it took then would be wiped when it rejoins as a replica.
**Allow Writes Without a Replica** lets such writes count anyway: while no replica is connected, a failover can then
lose an open breaker, a sign-in count or a run lock, and two runs can hold one account's lock. Deletes (a reset, a
released lock) are not confirmed: if a failover loses one, the breaker stays open or the lock holds until it expires.

During a failover, case by case:
- **The master is down and the sentinels still name it**: a run that starts gets no answer from it and stops with an
  error item and no login (`..., so no login was tried.`). Fails closed. Retry once the failover is over (n8n's
  **Retry On Fail** works).
- **The sentinels disagree** (some have not seen the failover, some cannot be reached, a partition): without a
  majority on one master the run stops the same way, naming what each sentinel said. Fails closed.
- **The named server is not the master yet**: `ROLE` says replica, and the run stops the same way. Fails closed.
- **The old master is still alive** (a planned `SENTINEL FAILOVER`, a frozen master that comes back, the minority side
  of a partition): it has no replica connected, so the writes of runs still connected to it fail. Fails closed, unless
  **Allow Writes Without a Replica** is on: then this is where breakers, sign-in counts and locks are lost.
- **A run under way loses its master**: its connection fails and the node does not reconnect. A breaker it trips is
  kept in the workflow's static data and stops the rest of that execution; other workflows on the same account do not
  see it. Its run lock had been confirmed on a replica, so the promoted one holds it until it expires (the run budget
  plus one minute): runs on that account are `busy` until then. Fails closed.
- **A replica lags or is cut off**: a write it does not confirm within 2 s fails as above. Fails closed.
- **Limit**: an old master cut off together with one of several replicas still gets its writes confirmed by that
  replica, and a run already connected to it keeps writing there until the partition heals and the failover wipes those
  writes. New runs do not reach it: the majority of sentinels names the new master. The server settings below narrow
  this; the node cannot close it alone.

**Recommended server settings.** On every Redis server set `min-replicas-to-write 1` and `min-replicas-max-lag 10`. The
old master then refuses writes itself (`NOREPLICAS`) as soon as it has no good replica, whoever writes to it. The price:
a new master without a replica refuses writes too, so runs stop until a replica is back, the same as the node's own rule.
Keep `replica-priority` equal (the default), so the sentinels prefer the replica with the newest data.

**Announced addresses.** n8n connects to the address the sentinels name, as they name it. Make the Redis servers and
sentinels announce addresses n8n can reach: `replica-announce-ip` (and `replica-announce-port`) on the servers,
`sentinel announce-ip` on the sentinels, or host names with `sentinel resolve-hostnames yes` and
`sentinel announce-hostnames yes`. When they do not, runs stop with `The Redis master the sentinels name, ADDRESS, could
not be reached (...)`, and the credential test says the same.

**ACL users.** On the Redis servers, the node's user needs
`ACL SETUSER rpa on >PASSWORD ~playwrightGuard:* +get +set +del +eval +select +ping +quit +role +wait +info` (`+info`
only for the credential test's check: without it the test warns). On the sentinels it sends only
`SENTINEL GET-MASTER-ADDR-BY-NAME` after authenticating, so a sentinel user needs
`ACL SETUSER rpa-sentinel on >PASSWORD +sentinel|get-master-addr-by-name` and nothing else.

## The line in RPA Queue

Work handed to RPA Queue waits in its queues until a workflow takes it. These commands run in RPA Queue's container
with its admin key, which is off until you turn it on ([RPA Queue: the admin key](../install/rpa-queue.md#7-the-admin-key)).
On the compose stack each starts with `docker compose exec rpa-queue /opt/rpa-queue/entrypoint.sh`, on Kubernetes with
`kubectl -n rpa exec deploy/rpa-browser-queue -- /opt/rpa-queue/entrypoint.sh`.

### See the line

`control items <queue>` lists the items of one queue that can be handed out now, by id, 100 at a time.
Each line holds the item's id, its status, its attempt, how long ago it last changed (`45s`, `12m`, `3h`, `2d`), its
reference, and why it is in review or how it failed. It never shows a payload, a result or an error text.

```
control items invoices
ID  STATUS  ATTEMPT  SINCE  REFERENCE  REASON
41  new  0  12m  INV-1041  -
42  new  1  3m  INV-1042  -
```

`--status` picks another status: `new` (the default), `deferred`, `in_progress`, `done`, `failed` or `review`. For an
item in review the last column says why: `submitted` (it failed after a write may have gone out), `deferred` (it was
deferred too often, and nothing ran on its last try) or `lock_expired` (its lock ran out with no result). For a failed
item it says `business`, `system` or `cancelled`. When there are more items, the last line gives the command for the
next page, with `--after <id>`. `--json` prints the admin API's answer as it came, error texts included
(`GET /v1/admin/queues/<queue>/items`).

### Cancel a waiting item

`control item cancel <id>` ends an item that waits, `new` or `deferred`: it becomes `failed` with the failure kind
`cancelled` and is never handed out. It no longer counts as work waiting for what its queue feeds. An item a bot holds
cannot be cancelled: the command is refused with `invalid_state`, and the item runs on. Neither can a finished item or
one in review (decide that one with `control item resolve`). Cancel and a claim of the same item at the same moment
never both happen: one of them wins.

A cancel is recorded as the audit event `queue.item.resolve`, with `from` the status the item had, `to: "failed"` and
`reason: "cancel"` ([Audit events](audit-events.md#events)). No workflow runs for it. A read of the item shows it
`failed` and final, with `failureKind: "cancelled"` ([Reading one item](rpa-control-protocol.md#reading-one-item)).
The admin API's route is
`POST /v1/admin/items/<id>/cancel` ([Admin API](../../images/control/README.md#admin-api)).

### An alert on the oldest waiting item

`rpa_queue_oldest_ready_seconds{queue}` says how long the oldest item that can be handed out has waited in each queue,
and the alert `RPAQueueItemWaitingLong` fires when that passes an hour for 5 minutes. The hour is yours to change in
the rule ([RPAQueueItemWaitingLong](monitoring.md#rpaqueueitemwaitinglong)).

## Login breaker and run lock

One failed login stops every further login with that Site Login and username, so a wrong password does not lock the
account. A Site Login whose username is an expression keeps one breaker per account
([One bot, many accounts](../guides/many-accounts.md)). After `login_failed`, a corrected username, password or TOTP
Secret gets one try. Adding, replacing or removing the Site Login's TOTP Secret also counts as a changed login and gets one try.
In the other cases (the login was right, or the account was locked), type a
new **Login Breaker Reset Key**. To tell a corrected login from the rejected one, the breaker keeps a fingerprint of
the rejected login: a salted scrypt hash, keyed with the TOTP Secret when there is one. It holds no username or
password, but someone who can read the workflow's static data or Redis can test guesses against it. Breaker and lock
keys hold a short SHA-256 of the username, so they can also test a guessed username.

n8n saves the breaker with the workflow's static data only for production runs, not for manual executions: a breaker
tripped in a manual execution holds until n8n restarts. With RPA Redis it is kept in Redis. The Site Login and username
also key the run lock: two workflows with the same Site Login and username share it (`busy`). A Site
Login that n8n reports without an id is a configuration error (`The RPA Site Login credential has no id. Save the credential, then select it again on this node.`).

## Other settings

- **Instance policy**: `RPA_POLICY_FILE` (or `RPA_POLICY`) on every n8n process sets which approval keys the
  instance trusts, which browsers, RPA Control and RPA Queue services its workflows may use, and whether direct desktop runners are
  allowed. Workflows cannot loosen it ([Instance policy](instance-policy.md)).
- **Hosts are exact.** Case and default ports do not matter, and wildcards are not allowed. With a Site Login, add
  every site the login redirects to under **Sites the Browser May Open**. If an allowed site loads a script, style or
  image from another CDN, add it under **Sites It May Load Files From**. List the sites an embedded widget loads from
  under **Sites Allowed in Embedded Frames**.
- **Long work**: a run of Run Steps lasts at most 10 minutes, the wait for a free machine through RPA Control
  included, and no setting raises it. A browser run's wait for a free session comes before those 10 minutes. Work that does not fit goes in queue items, each execution taking a share, or,
  for desktop steps, through **One Session for All Items**, which runs every input item in one session with one
  sign-in and one start of the app, still within those 10 minutes; items it does not reach fail `not_started`
  ([One Session for All Items](../guides/desktop-bot.md#one-session-for-all-items)). Which to use, and what each does
  on a failure: [Many items and long work](../guides/long-work.md).
- **Shutdown**: `N8N_GRACEFUL_SHUTDOWN_TIMEOUT` (30 s) can cut a run short during a deploy. Set it above **Max Seconds**
  if runs must finish. With n8n's Terraform module it is the `n8n_graceful_shutdown_timeout` input, with a larger
  `n8n_termination_grace_period` (see "Workers and long runs").
- **Binary data**: traces, screenshots, PDFs and files are n8n binary data. Watch the database size, or use n8n's
  filesystem or S3 binary data mode.
- **Who can roll a bot back**: anyone who can edit the `playwright_steps` Data Table can switch a bot back to an
  earlier approved version. They cannot make it run steps nobody approved. Limit who can edit Data Tables. **RPA:
  Operations** mails when a bot runs below its highest approved version.
- **Alerts and clean-up**: `npx n8n-nodes-rpa setup --alerts <address>` sets up **RPA: Operations**, which deletes
  run rows and rejected or superseded step rows after 90 days, and mails about offline or outdated machines,
  enrollments that wait for approval, runner policies that differ in a pool, work queue items in review in RPA Queue,
  rolled-back bots and failed runs. Without it the Data Tables grow
  for good ([RPA: Operations](templates.md#rpa-operations)).
- **A second site with its own Site Login** in the data feed needs a copy of **RPA: Approve by email** too, with the new
  Site Login on its **Sign steps**: steps signed by the original are bound to the original Site Login.
- **Support**: best effort, through [GitHub issues](https://github.com/jb-n8n/n8n-nodes-rpa/issues). Report security
  issues as [`SECURITY.md`](../../SECURITY.md) describes.
