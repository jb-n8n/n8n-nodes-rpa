# RPA for n8n

**For:** everyone. **What:** what RPA for n8n does, how its parts fit together, and which page to read next.

RPA is an n8n community node that drives a browser and Windows desktop apps the way a person would: it signs in,
clicks, types, reads values and tables, and downloads files. A bot runs only steps that a person reviewed and approved,
and a bot whose site or app changed can repair itself with an AI chat model, for a person to approve.

> **Version 0.3.0**: the node on npm, the images `ghcr.io/jb-n8n/rpa-browser:0.3.0` and `ghcr.io/jb-n8n/rpa-control:0.3.0`
> and the Windows package (GitHub Release `desktop-v0.3.0`). For self-hosted n8n. An open-source project (MIT), not an official n8n product.

## What you can do

- **Browser bots.** Sign in to a website (a one-time code too), click, type, read tables and download files.
- **Windows desktop bots through RPA Control.** Your Windows Server machines dial out to RPA Control, and n8n asks it
  for a free machine of a pool. No machine opens an inbound port, and nobody needs to be signed in.
- **Work queues.** Add items to a queue in RPA Control, and the RPA Queue Trigger starts a workflow for each one. An
  item that failed after a write may have gone out waits for a person instead of running again.
- **Approvals signed with a key pair.** A person approves every step, and the workflows that run bots cannot approve.
- **Self-healing with proof.** When a page or a window changed, a chat model repairs the steps, the engine proves the
  repair, and a person approves it as the next version.
- **Bring the bots you have.** Import a UiPath project, a Chrome Recorder export, Playwright code or an RPA recording
  ([Move a bot](docs/guides/move-a-bot.md)). n8n's own nodes do the Excel, email, HTTP calls, loops and decisions.

## How it works

```mermaid
graph LR
  subgraph N8N["n8n"]
    NODE["RPA node"]
    TRIG["RPA Queue Trigger"]
    TABLES[("Data Tables: steps and runs")]
  end
  MODEL["Chat model, for repairs"]
  BROWSER["Browser service: token check, up to 4 sessions"]
  subgraph CTRL["RPA Control"]
    SVC["Service listener: the one https address"]
    ADMIN["Admin listener: 127.0.0.1:8081, admin API and console"]
  end
  PG[("PostgreSQL")]
  POOL["Windows Server pool: RPA Supervisor and runner"]
  ONE["One Windows machine: runner on TCP 8765"]
  SIEM["Your SIEM"]
  IDP["Identity provider, OIDC"]
  NODE --> TABLES
  NODE -- "repairs" --> MODEL
  NODE -- "ws or wss, token" --> BROWSER
  NODE -- "https and wss, client key" --> SVC
  TRIG -- "https, client key" --> SVC
  POOL -- "dials out, 443 by default, machine key" --> SVC
  SVC --> PG
  SVC -- "signed audit events" --> SIEM
  ADMIN -- "console sign-in" --> IDP
  NODE -. "direct connection: wss, Connection Line" .-> ONE
```

- **n8n** holds the RPA node, the RPA Queue Trigger, the credentials, and two Data Tables: the bots' approved steps and
  their run log. The setup command installs the workflows the node needs ([Templates](docs/reference/templates.md)).
- **The browser service** runs Chromium behind a token check. The **RPA Browser** credential holds its address and token.
- **RPA Control** has one `https://` address for machines and n8n, its own PostgreSQL, and an admin listener. n8n's
  **RPA Control** credential holds a client key that reaches only its pools and queues.
- **The Windows machines** run the desktop runner and the RPA Supervisor, which dials out to RPA Control with a key
  that never leaves the machine and signs the bot user in for each run.
- **The direct connection** is the other way for one machine on n8n's network: n8n connects to its runner on TCP 8765
  with the **Connection Line** the installer prints.

Every part, the keys each one holds and how a run, an approval and a work queue item go: [Architecture](docs/architecture.md).

## Requirements

- A **self-hosted n8n** 2.45 or later ([Compatibility](docs/reference/compatibility.md)) that allows community
  packages. n8n Cloud runs only verified community nodes, and a node that drives a browser cannot be verified.
- For browser bots: a **browser service**: the `rpa-browser` image, this repository's compose stack, or a hosted one.
- For desktop bots through RPA Control: **Windows Server 2019 or later**, and RPA Control with a **PostgreSQL**
  database (16 to 18 tested), a **DNS name** and a **certificate** that the machines and n8n trust.
- For one machine on the direct connection: Windows Server 2019 or later, or Windows 10 or 11 with automatic sign-in or
  a person signed in, which n8n reaches on TCP 8765.
- For self-repair: a **chat model** connected to the node.

## Quick start

Try a first browser bot on your computer with the compose stack: n8n with the node, a browser and a sample site. You
need Docker with Compose and `openssl`:

```bash
git clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa
test -f .env || printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
docker compose up --build -d
```

Open http://localhost:5678 and create the owner account. Then set up the import form with the sample site's
**RPA Site Login**:

```bash
RPA_BROWSER_TOKEN="$(sed -n 's/^BROWSER_TOKEN=//p' .env)" docker compose exec -e RPA_BROWSER_TOKEN n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/ --sample-site
```

Open the address it prints, upload `docs/samples/sandbox-line-items.steps.json`, review its steps and choose
**Approve and sign**. Import the workflow file the form gives you into n8n and run it: it signs in to the sample site
and returns a report as a CSV file. Each step, and what to do when one fails: [Your first browser bot](docs/guides/browser-bot.md).

## Install

You need the first two parts, then a browser for browser bots, or RPA Control and the Windows package for desktop bots.

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. The GitHub Release
   `v0.3.0` carries the same tarball with a build attestation, and the
   [n8n operator reference](docs/reference/operator.md#install-the-node) covers installing it in a Docker image and in queue mode.
2. **The setup command**, once and after each upgrade. Run where n8n runs, as n8n's user, it needs no API key (not in
   queue mode). With n8n in Docker: `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.
   From anywhere else (Node.js 22.12 or later), with an n8n API key: `npx n8n-nodes-rpa@0.3.0 setup --url <n8n address>`.
   It makes the key pair (**RPA Step Signing** and **RPA Step Verification**), the import form
   **RPA: Import and approve a bot**, **RPA: Approved steps** and **RPA: Coding agent access**. Add `--browser-url <ws-url>` for the browser, or
   `--control <url> --control-key-file <file>` for RPA Control ([The setup command](docs/reference/operator.md#the-setup-command)).
3. **A browser**, for browser bots: the image `ghcr.io/jb-n8n/rpa-browser:0.3.0` (from the `browser-v0.3.0` tag, with a
   build attestation), the compose stack, or a hosted one ([Where the browser runs](#where-the-browser-runs)).
4. **RPA Control**, for desktop bots: the image `ghcr.io/jb-n8n/rpa-control:0.3.0`. In the compose stack,
   `docker compose --profile desktop up --build -d` adds it and its PostgreSQL ([Desktop bots through RPA Control](docs/install/rpa-control.md));
   with the Helm chart or on Amazon ECS: [RPA Control on Kubernetes and Amazon ECS](docs/install/rpa-control-kubernetes.md).
5. **The Windows package**, for desktop bots: from the GitHub Release `desktop-v0.3.0`, download `Get-Rpa.ps1`, check
   it with `gh attestation verify`, and run `.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt`
   as administrator, with an enrollment token from RPA Control. For many machines, push the MSI
   ([Windows fleet](docs/install/windows-fleet.md)). Every step: [Windows guide](docs/install/windows.md). One machine on
   n8n's network: [the direct connection](docs/install/windows.md#6-connect-n8n).

## Ways in

### A browser bot

Record the work with Chrome's Recorder, write the steps, or let a chat model build the first version from a goal.
Upload it on the import form, approve it, and run the workflow the form gives you. Then let it repair itself when the
site changes. Guide: [Your first browser bot](docs/guides/browser-bot.md).

### A Windows desktop bot

1. Start RPA Control, and make an enrollment token for a pool and a client key for n8n.
2. On Windows Server, run `.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt` as
   administrator. The machine enrolls in the pool and dials out.
3. Set up n8n with one command: the **Import a bot** form, and the RPA Control credential (`setup --control`).
4. Record the work with the **RPA Recorder**, allow the app with one button, and choose **Show the file**.
5. Upload the recording on the form, review the steps and approve them.
6. Import the workflow the form gives you. On its Run Steps node, set **Desktop Connection** to **Through RPA Control**,
   pick the RPA Control credential, set **Machine or Pool** to **A Pool** and type the **Pool Name**. Add the password and run it.

Guides: [Your first Windows desktop bot](docs/guides/desktop-bot.md), [Record a bot](docs/guides/record-a-bot.md). One
machine on n8n's network, or Windows 10 and 11:
[the direct connection](docs/guides/desktop-bot.md#one-machine-on-n8ns-network-the-direct-connection).

### Move a bot you already have

Upload a UiPath project, a Chrome Recorder export, Playwright code, an RPA recording, or steps you wrote on the import
form. The next page shows what the import made and what it left out; approve it and run the workflow it gives you.
Guide: [Move a bot](docs/guides/move-a-bot.md).

### With a coding agent

Connect the agent to n8n's MCP server and point it at the guide: `npx n8n-nodes-rpa@0.3.0 guide` prints
[AGENTS.md](AGENTS.md), and `guide --skill` the builder skill ([`skills/rpa-bot-builder/SKILL.md`](skills/rpa-bot-builder/SKILL.md)).
The agent works through **RPA: Coding agent access**: it tries steps with every write blocked, sends them to you for
approval by email (or hands them to you for the import form), and wires the workflow around an approved bot. It never
sees the approval link, and asks you for what only you can do: credentials, the Site Login's lists, an approval.

## Where the browser runs

The node does not ship a browser. The **RPA Browser** credential points at one: the compose stack's
(`ws://browser:3000/`) to try it out; the `rpa-browser` image (`ghcr.io/jb-n8n/rpa-browser:0.3.0`) on Docker,
Kubernetes or Amazon ECS in production ([Kubernetes](docs/deploy/kubernetes.md), [Amazon ECS](docs/deploy/aws-ecs.md));
a hosted browser; or the browser the Windows package adds with `-WithBrowser`, on a machine n8n reaches directly and
not on a machine that dials out to RPA Control.

If n8n cannot connect, start the compose stack's browser with `docker compose up -d browser`, or on a Windows machine
run `rpa status` there, in an administrator PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Every
option, the token gate, TLS and version matching: [n8n operator reference](docs/reference/operator.md#where-the-browser-runs).

## Documentation

- **Build a bot:** [Your first browser bot](docs/guides/browser-bot.md), [Your first Windows desktop bot](docs/guides/desktop-bot.md),
  [Record a bot](docs/guides/record-a-bot.md), [Move a bot](docs/guides/move-a-bot.md), [Many items and long work](docs/guides/long-work.md),
  [One bot, many accounts](docs/guides/many-accounts.md), [AGENTS.md](AGENTS.md) for coding agents.
- **Run the Windows machines:** [Windows guide](docs/install/windows.md), [Windows fleet and the MSI](docs/install/windows-fleet.md),
  [Proxies](docs/install/windows-proxy.md), [Domain bot users](docs/install/windows-domain.md), [No internet access](docs/install/offline-mirror.md),
  [Licensing note](docs/install/licensing.md), [Desktop support](docs/reference/desktop-support.md).
- **Run the platform:** [Desktop bots through RPA Control](docs/install/rpa-control.md),
  [RPA Control on Kubernetes and Amazon ECS](docs/install/rpa-control-kubernetes.md), [The RPA Control console](docs/install/rpa-control-console.md),
  [n8n operator reference](docs/reference/operator.md), [Backup and restore](docs/reference/backup-and-restore.md),
  [Capacity](docs/reference/capacity.md), [Compatibility](docs/reference/compatibility.md).
- **Review security:** [Architecture](docs/architecture.md), [Security](docs/reference/security.md), [Threat model](docs/reference/threat-model.md),
  [Instance policy](docs/reference/instance-policy.md), [Audit events](docs/reference/audit-events.md), [AI data](docs/reference/ai-data.md),
  [RPA Control protocol](docs/reference/rpa-control-protocol.md).

Reference: [steps](docs/reference/steps.md), [errors](docs/reference/errors.md), [templates](docs/reference/templates.md),
and [operations](docs/reference/operations.md): eight credentials, sixteen operations and the RPA Queue Trigger.
What changed: [Changelog](CHANGELOG.md), and [upgrading from 0.2.0](CHANGELOG.md#upgrading-from-020).

## Limitations

- **Self-hosted n8n 2.45 or later, in the 2.x line**, not n8n 3 or n8n Cloud. AGENTS.md names n8n 2.45's MCP tools.
- **Windows apps:** Citrix and other remote displays, Java apps, on-screen text recognition and SAP GUI for Windows have
  no equivalent; a bot runs on the desktop of a bot user of its own. The recorder is verified on WinForms and Win32
  apps; the runner drives WPF and WebView2 apps with gaps ([Desktop support](docs/reference/desktop-support.md#not-supported)).
  Desktop steps have no loops, right-click, scroll, drag, hover or screenshot step, and drive one app per run
  ([Steps](docs/reference/steps.md#desktop-steps)).
- **Windows 10 and 11** have no unattended sign-in, and so no RPA Control: bots run there on the direct connection. A
  machine on the 0.2 package does not connect through RPA Control either.
- **Fixed limits:** a run of Run Steps lasts at most 10 minutes, the wait for a free machine included. A work queue's
  lock (3,600 s at most), attempts (3) and retention (30 days) have no setting.
- **RPA Control** runs as one replica or two, and only one serves at a time. The chart brings no database. The compose
  stack does not offer the console; the Amazon ECS module has no console settings and cannot set
  `RPA_CONTROL_TLS_POST_QUANTUM=require`. Machines and n8n use one `https://` address, with a certificate both trust.
  The capacity page measured 1,000 simulated machines on one host, not real Windows machines.
- **Signatures are not post-quantum:** approvals are Ed25519, a machine's identity is ECDSA P-256
  ([Post-quantum cryptography](docs/reference/security.md#post-quantum-cryptography)).
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.
- **An agent connected to the MCP as the n8n owner can sign.** Guards make a self-approval harder and visible; for
  approval an agent cannot get around, connect the MCP as another n8n member
  ([Security](docs/reference/security.md#agents-and-the-n8n-mcp)).
- **A remote browser looks names up itself**: limit the browser's network
  ([Names a remote browser looks up](docs/reference/security.md#names-a-remote-browser-looks-up)).
- **External secrets** (a `$secrets` reference in the RPA Site Login's Username, Password and TOTP Secret) need n8n's
  Enterprise plan; the first use on a worker is a manual check ([Security](docs/reference/security.md#secrets-from-an-external-secrets-store)).

## Security

What a run may do, what signing and approval cover, and the agent guards are in the
[security reference](docs/reference/security.md). **RPA Step Signing** holds the private key that approves;
**RPA Step Verification** holds the public keys that Run Steps checks, so a workflow that runs bots cannot approve.
Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes. Third-party software and its licences:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Contributing

You need Node.js 22.12 or later (22.18 or later to build the workflow patterns; the tests of n8n's vm expression engine
need 24 or later and are skipped below it), pnpm 10.32.1, Docker with Compose, and a local Chromium for the engine tests
(`npx playwright@1.63.0 install chromium`).

```bash
pnpm install
pnpm -r build
pnpm test
```

The repository holds the engine (`packages/engine`), the node (`packages/n8n-nodes-rpa`), the sample site
(`sandbox/portal`), the browser image (`images/browser`), RPA Control (`images/control`), the deployment files
(`deploy/`), the Windows package (`desktop/`), and the guide and skill for coding agents (`AGENTS.md`, `skills/`).
[CONTRIBUTING.md](CONTRIBUTING.md) has every suite, the layout and the rules for changes. License: [MIT](LICENSE).
