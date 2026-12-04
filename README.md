# n8n-nodes-rpa: RPA for n8n

RPA is an n8n community node that drives a browser and Windows desktop apps the way a person would: it signs in,
clicks, types, reads values and tables, and downloads files. Together with n8n's own nodes it does the work of a
UiPath or Power Automate Desktop bot. A bot runs only steps that a person reviewed and approved, and a bot whose site or
app changed can repair itself with an AI chat model, for a person to approve.

> **Version 0.3.0**: the node on npm, the images `ghcr.io/jb-n8n/rpa-browser:0.3.0` and `ghcr.io/jb-n8n/rpa-control:0.3.0`
> and the Windows package (GitHub Release `desktop-v0.3.0`). For self-hosted n8n. An open-source project (MIT), not an official n8n product.

## What you can do

| What your bot does today | How you do it here |
|---|---|
| Signs in to a website, with a one-time code | A **Site Login** credential and a `signIn` step: the password stays in n8n's credential store |
| Clicks, types and reads on a website | Browser steps, recorded with Chrome's Recorder or written as a step list |
| Clicks, types and reads in a Windows app | Desktop steps, recorded with the RPA Recorder on the Windows machine |
| Exports a report and saves the file | A `download` step (browser) or `expectFile` step (desktop) that returns the file to n8n, with checks on its name and columns |
| Runs on a schedule on a robot machine | An n8n Schedule Trigger. On Windows Server, nobody needs to be signed in |
| Excel, email, HTTP calls, loops and decisions | n8n's own nodes around the steps |
| Breaks when the screen changes | Browser and desktop steps can repair themselves with an AI chat model. A person approves every repair |

You can bring bots you already have (a UiPath project, a Chrome Recorder export, Playwright code or a recording of a
Windows app), build new ones, or let a coding agent such as Claude Code or Codex build them through the n8n MCP server.

## How it works

```mermaid
graph LR
  P[You] -- upload or record a bot --> F[Import form in n8n]
  A[Coding agent] -- n8n MCP --> E[Agent entry in n8n]
  F -- review and approve --> S[(Signed steps)]
  E -- send for approval --> S
  S --> R[RPA node: Run Steps]
  R -- browser bots --> B[Browser service]
  R -- desktop bots --> W[Windows runner]
  R -- site or app changed --> M[AI chat model]
  M -- repaired steps, for you to approve --> S
```

1. **A bot is a list of steps.** You import, record or write it, then review every step on the import form and
   approve it. **Sign Steps** signs the approved steps, and **Run Steps** runs only steps whose signature matches.
2. **A run drives a real browser or a real Windows app.** Browser bots run in a browser service the RPA Browser
   credential points at; desktop bots run on a Windows machine with the RPA runner installed.
3. **When a site or app changes,** an AI chat model finds the new way, the engine proves the fix in a fresh start, and
   the repaired steps come to you for approval as the next version.

Every component and how they talk to each other: [Architecture](docs/architecture.md).

### The workflows that come with the package

RPA is a node plus a few n8n workflows. Some parts can only be workflows: n8n lets only its own Data Table nodes write
to Data Tables, passes a person's n8n sign-in only to its own form nodes, and shows agents only workflows through its
MCP. So the package ships those parts as workflows, and the node depends on them. The setup command installs and
updates the ones it needs; you import the others from the package's `templates/` folder.

| Workflow | Role | What depends on it |
|---|---|---|
| **RPA: Import and approve a bot** | **Required.** Installed by setup | The review page where a person approves and signs a bot |
| **RPA: Approved steps** | **Required.** Installed by setup | Every workflow that runs an approved bot reads its steps through it ([Templates](docs/reference/templates.md#rpa-approved-steps)) |
| **RPA: Approve by email** | **Required for approval by email**, which self-repair and coding agents use | Repaired steps and an agent's `approve` wait here for a person |
| **RPA: Coding agent access** | Installed by setup; used only by coding agents | The one workflow an agent may call through the n8n MCP |
| **RPA: One-time sign-in code** | Needed only for sites that send a one-time code | Sign-ins that read a code from email or an authenticator |
| **RPA: Operations** | Optional, `setup --alerts <email>` | Alerts by mail and the daily clean-up of the two Data Tables |
| **RPA example: Scheduled bot with self-repair**, **RPA example: Connection check**, **RPA example: Hello world** | Examples | Nothing: starting points to copy |

Keep the required workflows in place and up to date: run the setup command again after you upgrade the node.

## Requirements

- A **self-hosted n8n** 2.45 or later ([Compatibility](docs/reference/compatibility.md)) that allows community
  packages. n8n Cloud runs only verified community nodes, and a node that drives a browser cannot be verified.
- For browser bots: a **browser service**: the `rpa-browser` image, the compose stack in this repository, or a hosted
  browser such as Browserless.
- For desktop bots: a **Windows Server 2019 or later** machine that n8n reaches on the runner's port, or that dials
  out to RPA Control, which needs no inbound port on the machine.
- For self-repair: a **chat model** connected to the node (tested with Anthropic's Claude).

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

You need the first two parts, plus a browser for browser bots and the Windows package for desktop bots.

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. The GitHub Release
   `v0.3.0` carries the same tarball with a build attestation, and the
   [Operator guide](docs/reference/operator.md#install-the-node) covers installing it in a Docker image and in queue mode.
2. **The setup command**, once. Run where n8n runs, as n8n's user, it needs no API key (not in queue mode). With n8n
   in Docker: `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.
   From anywhere else (Node.js 22.12 or later), with an n8n API key and the node's version:
   `npx n8n-nodes-rpa@0.3.0 setup --url <n8n address>`. It makes the **RPA Step Signing** key, the import form
   **RPA: Import and approve a bot** (approved by the n8n owner, or `--approver <email>`), **RPA: Approved steps**, which
   bots read their approved steps through, and **RPA: Coding agent access** for coding agents. Add
   `--browser-url <ws-url>` (token in `RPA_BROWSER_TOKEN`) for the browser, `--windows` for a Windows machine, or
   `--site-login "<name>"` for your site's Site Login; `npx n8n-nodes-rpa@0.3.0 setup --help` lists every option.
3. **A browser**, for browser bots: the image `ghcr.io/jb-n8n/rpa-browser:0.3.0` (from the `browser-v0.3.0` tag, with a
   build attestation), the compose stack, the browser the Windows package adds, or a hosted one
   ([Where the browser runs](#where-the-browser-runs)).
4. **The Windows package**, for desktop bots: from the GitHub Release `desktop-v0.3.0`, download `Get-Rpa.ps1`, check
   it with `gh attestation verify`, and run `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` as administrator. It
   installs the desktop runner, the RPA Recorder and the policy tool, and prints the **Connection Line** that
   `setup --windows` takes. Every step: [Windows guide](docs/install/windows.md).

## Ways in

### A browser bot

Record the work with Chrome's Recorder, write the steps, or let a chat model build the first version from a goal.
Upload it on the import form, approve it, and run the workflow the form gives you. Then let it repair itself when the
site changes. Guide: [Your first browser bot](docs/guides/browser-bot.md).

### A Windows desktop bot

1. On Windows Server, run `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` as administrator. It gives a **Connection Line**.
2. Set up n8n with one command: the **Import a bot** form, and the Windows machine from the line you paste.
3. Record the work with the **RPA Recorder**, allow the app with one button, and choose **Show the file**.
4. Upload the recording on the form, review the steps and approve them.
5. Import the workflow the form gives you, add the password, and run it.

Guides: [Your first Windows desktop bot](docs/guides/desktop-bot.md), [Record a bot](docs/guides/record-a-bot.md).
For a pool of machines, or machines n8n cannot reach, they dial out to RPA Control:
[Desktop bots through RPA Control](docs/install/rpa-control.md).

### Move a bot you already have

Upload a UiPath project, a Chrome Recorder export, Playwright code, an RPA recording, or steps you wrote on the import
form. The next page shows what the import made and what it left out; approve it and run the workflow it gives you.
Power Automate Desktop has no importer: the guide maps its actions to n8n nodes and steps.
Guide: [Move a bot](docs/guides/move-a-bot.md).

### With a coding agent

Connect the agent to n8n's MCP server and point it at the guide: `npx n8n-nodes-rpa@0.3.0 guide` prints
[AGENTS.md](AGENTS.md), and `guide --skill` the builder skill ([`skills/rpa-bot-builder/SKILL.md`](skills/rpa-bot-builder/SKILL.md)).
The agent works through **RPA: Coding agent access**: it tries steps with every write blocked, sends them to you for
approval by email (or hands them to you for the import form), and wires the workflow around an approved bot. It never
sees the approval link, and asks you for what only you can do: credentials, the Site Login's lists, an approval.

## Where the browser runs

The node does not ship a browser. The **RPA Browser** credential points at one:

| Browser | When |
|---|---|
| The compose stack in this repository (`ws://browser:3000/`) | Trying it out ([browser bot guide](docs/guides/browser-bot.md)) |
| The browser the Windows package adds with `-WithBrowser` | Bots on that Windows machine ([Windows guide](docs/install/windows.md)) |
| The `rpa-browser` image (`ghcr.io/jb-n8n/rpa-browser:0.3.0`), on Docker, Kubernetes or Amazon ECS | Production ([Kubernetes](docs/deploy/kubernetes.md), [Amazon ECS](docs/deploy/aws-ecs.md)) |
| A hosted browser such as Browserless | No browser to run yourself |

If n8n cannot connect, start the compose stack's browser with `docker compose up -d browser`, or on a Windows machine
run `rpa status` there, in an administrator PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Every
option, the token gate, TLS and version matching: [Operator guide](docs/reference/operator.md#where-the-browser-runs).

## Documentation

| Page | What it covers |
|---|---|
| [Your first browser bot](docs/guides/browser-bot.md) | From nothing to a first browser bot, then one that repairs itself |
| [Your first Windows desktop bot](docs/guides/desktop-bot.md) | Install, connect, record, approve and run |
| [Record a bot](docs/guides/record-a-bot.md) | The RPA Recorder, stage by stage |
| [Move a bot](docs/guides/move-a-bot.md) | UiPath, recordings, Playwright code, step documents, Power Automate Desktop |
| [One bot, many accounts](docs/guides/many-accounts.md) | One Site Login, one approval and one workflow for every account of a site |
| [Many items and long work](docs/guides/long-work.md) | A loop of items, One Session for All Items or a work queue: which to use and what each does on a failure |
| [Architecture](docs/architecture.md) | Every component and how they talk, for browser and desktop bots |
| [AGENTS.md](AGENTS.md) | For coding agents: the rules, the agent entry, the `n8n-nodes-rpa` command, the recipe |
| [Windows guide](docs/install/windows.md) | For the administrator: install, sign-in modes, the `rpa` command, allowing apps, upgrades |
| [Desktop bots through RPA Control](docs/install/rpa-control.md) | RPA Control with the compose stack, from nothing to a run on a pool of machines |
| [RPA Control on Kubernetes and Amazon ECS](docs/install/rpa-control-kubernetes.md) | The chart and Terraform, two replicas, and [the console with single sign-on](docs/install/rpa-control-console.md) |
| [Windows fleet](docs/install/windows-fleet.md) | The MSI: silent installs with Intune or Configuration Manager, enrollment; [proxies](docs/install/windows-proxy.md) and [domain bot users](docs/install/windows-domain.md) |
| [No internet access](docs/install/offline-mirror.md) | Installing and upgrading from your own mirror: which files and images, how to check them, how each installer takes them |
| [Audit events](docs/reference/audit-events.md) | What RPA Control and the node record, and how to send it to your SIEM |
| [Instance policy](docs/reference/instance-policy.md) | For whoever runs n8n: the approval keys and services every RPA run on the instance may use |
| [Operations](docs/reference/operations.md) | The node's operations and their fields: eight credentials, sixteen operations and the RPA Queue Trigger |
| [Steps](docs/reference/steps.md) | Every browser and desktop step, locators, conditions, sign-in, AI repair |
| [Templates](docs/reference/templates.md) | The workflow templates and the Data Tables |
| [Errors](docs/reference/errors.md) | Error codes and messages, and what to do |
| [Security](docs/reference/security.md) | What a run may do, signing, approval, agents, secrets; and the [threat model](docs/reference/threat-model.md): the parts, their boundaries, the main threats and the control for each |
| [Backup and restore](docs/reference/backup-and-restore.md) | What to back up of n8n, RPA Control and the Windows machines, and how to restore it |
| [AI data](docs/reference/ai-data.md) | What the node sends to a chat model, when, and how to limit it |
| [Operator guide](docs/reference/operator.md) | Installing the node, the browser service, queue mode |
| [Desktop support](docs/reference/desktop-support.md) | What the Windows runner can and cannot do with WinForms, Win32, WPF and WebView2 controls |
| [Compatibility](docs/reference/compatibility.md) | The n8n versions, browser image and Windows package each version works with |
| [Capacity](docs/reference/capacity.md) | How many machines one RPA Control holds, measured: memory, opening a run's channel, a failover under load |
| [Licensing note](docs/install/licensing.md) | What Microsoft's terms say about unattended automation on Windows |
| [Changelog](CHANGELOG.md) | What changed in each version, and [upgrading from 0.2.0](CHANGELOG.md#upgrading-from-020) |

## Limitations

- **Self-hosted n8n 2.45 or later, in the 2.x line.** The n8n MCP tool names in AGENTS.md are n8n 2.45's.
- **Windows:** Windows Server 2019 or later, tested on Windows Server 2022 and 2025. The recorder supports WinForms and
  Win32 apps; WPF apps and apps that show WebView2 are not supported yet (the runner drives WPF and WebView2 apps with
  gaps: [Desktop support](docs/reference/desktop-support.md)). SAP GUI, Citrix, Java apps and on-screen
  text recognition have no equivalent.
- **A Windows machine dials out to RPA Control over `https://` only**, and n8n reaches RPA Control at that same
  address: one DNS name, with a certificate the machines and n8n trust ([Desktop bots through RPA Control](docs/install/rpa-control.md)).
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.
- **Desktop steps** have no loops, right-click, scroll or drag ([Steps](docs/reference/steps.md#desktop-steps)), and
  some controls cannot be read ([Desktop support](docs/reference/desktop-support.md)).
- **An agent connected to the MCP as the n8n owner can sign.** Guards make a self-approval harder and visible; for
  approval an agent cannot get around, connect the MCP as another n8n member
  ([Security](docs/reference/security.md#agents-and-the-n8n-mcp)).
- **A remote browser looks names up itself**: limit the browser's network
  ([Names a remote browser looks up](docs/reference/security.md#names-a-remote-browser-looks-up)).
- **Queue mode:** run the setup command the API key way.
- **External secrets** (a `$secrets` reference in the RPA Site Login's Username, Password and TOTP Secret) needs n8n's Enterprise
  plan; the first use on a worker is a manual check ([Security](docs/reference/security.md#secrets-from-an-external-secrets-store)).

## Security

What a run may do, what signing and approval cover, and the agent guards are in the
[security reference](docs/reference/security.md). Report a vulnerability privately as [SECURITY.md](SECURITY.md)
describes. Third-party software and its licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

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
(`sandbox/portal`), the browser image (`images/browser`), the deployment files (`deploy/`), the Windows package
(`desktop/`), and the guide and skill for coding agents (`AGENTS.md`, `skills/`). [CONTRIBUTING.md](CONTRIBUTING.md)
has every suite, the layout and the rules for changes. License: [MIT](LICENSE).
