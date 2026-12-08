# RPA for n8n

RPA for n8n is a community node for robotic process automation. Bots sign in to websites and Windows desktop apps,
then click, type, read values and tables, and download files. Use it to automate systems that have no API.

A bot is a short list of **steps**. A person reads and approves the steps, and by default the node refuses to run
steps that have no approval. When a page or a window changes, a chat model can repair the steps, and a person approves
the repair.

> **Version 0.4.0** for self-hosted n8n 2.45 or later. Open source under the MIT license.
> This project is not an official n8n product.
> 0.4.0 is installed new. There is no upgrade from 0.3.0.

| Component | Release |
|---|---|
| Node | `n8n-nodes-rpa` on npm |
| Browser image | `ghcr.io/jb-n8n/rpa-browser:0.4.0` |
| RPA Queue image | `ghcr.io/jb-n8n/rpa-queue:0.4.0` |
| RPA Control image | `ghcr.io/jb-n8n/rpa-control:0.4.0` |
| Windows package | GitHub Release `desktop-v0.4.0` |

Steps are a JSON document. You can record them, import them from another tool, or write them by hand.

```json
{
  "name": "line-items",
  "startUrl": "https://erp.example.com/login",
  "steps": [
    { "intent": "Sign in", "signIn": {
        "username": { "label": "User ID" },
        "password": { "label": "Password" },
        "submit": { "role": "button", "name": "Sign in" } } },
    { "intent": "Open the report", "click": { "role": "button", "name": "Line Item Report" } },
    { "intent": "Choose company code 1000",
      "select": { "field": { "label": "Company Code" }, "value": "1000" } },
    { "intent": "Download the report",
      "download": { "trigger": { "role": "button", "name": "Export" }, "mime": ["text/csv"] } }
  ]
}
```

Each step finds its target by a label or a button name and states its intent. The user name and the password are not
in the steps. They come from an n8n credential.

The **RPA** node runs the steps. Standard n8n nodes handle the rest of the workflow, such as Excel, email, HTTP calls,
loops and decisions.

## What you can do

- **Browser bots.** Sign in to a website, including one-time codes, then click, type, read tables and download files.

- **Windows desktop bots.** Windows Server machines connect out to **RPA Control**, the control service you host. n8n
  asks RPA Control for a free machine from a pool, which is a named group of machines. No machine opens an inbound
  port, and nobody needs to be signed in to the machine.

- **Work queues.** Add items to a queue in **RPA Queue**, the work queue service, and the **RPA Queue Trigger** starts
  a workflow for each one. Work queues serve browser bots and desktop bots alike. An item that failed after it may
  have saved or sent something waits for a person instead of running again.

- **Approval before a run.** A person approves each version of a bot's steps, and the node checks the approval first.
  That check is on by default, and an [instance policy](docs/reference/instance-policy.md) can require it for every
  workflow.

- **Repair with a check.** When a page or a window changes, a chat model repairs the steps. The repaired steps run
  again from a fresh start, with every step that saves or sends held back. A person approves the result as the next
  version.

- **Import existing bots.** Import a UiPath project, a Chrome Recorder export, Playwright code, or a recording made
  with the RPA Recorder. See [Move a bot](docs/guides/move-a-bot.md).

## Quick start

Run a first browser bot on your computer. The compose stack in this repository starts n8n with the node, a browser,
a sample site, Mailpit for approval emails, and RPA Queue for work queues.

**Prerequisites:** Docker with Compose, and `openssl`.

**1. Start the stack.**

```bash
git clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa
./quickstart.sh
```

The script writes `.env` with one random value, the browser token. That is the password n8n uses to reach the
browser. Then it starts the stack and creates the n8n owner account, with a random password of its own, in
`n8n-owner-login.txt`. Last, it runs the setup command. That command creates the form you use to import and approve
bots, and an n8n credential for the sample site's sign-in.

The first build takes a few minutes. You can run the script again at any time. It keeps the values and the owner
account it finds.

**2. Sign in.** Open the form address the setup command prints. Sign in with the email and password in
`n8n-owner-login.txt`. When n8n asks whether the form may use your login, choose **Allow access**.

**3. Approve the sample bot.** On that form, upload `docs/samples/sandbox-line-items.steps.json`, read the steps and
choose **Approve and sign**.

**4. Run it.** Import the workflow file the form gives you into n8n and run it. The bot signs in to the sample site
and returns a report as a CSV file.

[Your first browser bot](docs/guides/browser-bot.md) explains each step and what to do when one fails.

**Work queues.** RPA Queue starts with the stack and needs no setting. One command makes the queue `invoices` and
connects n8n to it. [RPA Queue: install](docs/install/rpa-queue.md) explains it.

```bash
RPA_QUEUE_KEY="$(docker compose exec -T rpa-queue /opt/rpa-queue/entrypoint.sh queue-key invoices --feeds browser --limit 4)" docker compose exec -e RPA_QUEUE_KEY n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --queue https://rpa-queue --queue-ca-file /run/rpa-queue/ca.pem
```

## How it works

A bot is an n8n workflow. A trigger starts it, the RPA node runs the bot's approved steps, and your other nodes do the
rest. The RPA node drives a browser service for browser bots. For desktop bots it talks to RPA Control, the control
service that connects the Windows machines.

With a work queue there are two workflows. One adds items to a queue in RPA Queue, the work queue service. The other
starts once for each item and runs the bot. The diagram shows this setup.

Without a work queue a bot is one workflow, and its own trigger starts the RPA node.

```mermaid
graph TD
  subgraph RUNWF["n8n workflow: runs the bot for each queue item"]
    direction LR
    TRIG["RPA Queue Trigger: one run for each queue item"]
    NODE["RPA node: runs a bot's approved steps"]
    MODEL["Chat model node: repairs steps"]
    REST["Your other nodes: record the result, notify people"]
    TRIG --> NODE --> REST
    NODE -.- MODEL
  end
  subgraph ADDWF["n8n workflow: adds the work to a queue"]
    direction LR
    START["A trigger: schedule, webhook, form"]
    ADD["RPA node: Add Queue Items"]
    START --> ADD
  end
  RUNWF -- "repair requests" --> PROVIDER["The model's provider"]
  RUNWF -- "token" --> BROWSER["Browser service"] --> SITES["Websites"]
  RUNWF -- "client key" --> CTRL["RPA Control: Windows machines"]
  RUNWF -- "claims items, client key" --> QUEUE["RPA Queue: work queues"]
  ADDWF -- "adds items, client key" --> QUEUE
  CTRL ~~~ WIN["Windows Server machines"]
  WIN -- "dial out on 443, machine key" --> CTRL
  QUEUE & CTRL -- "signed audit events" --> SIEM["Your SIEM"]
  QUEUE & CTRL --> PG[("PostgreSQL: one database for each service")]
```

[Architecture](docs/architecture.md) describes every component, the keys each one holds, and the path of a run, an
approval and a work queue item.

## Requirements and install

**Requirements**

- A **self-hosted n8n** 2.45 or later ([Compatibility](docs/reference/compatibility.md)), in the 2.x line, that allows
  unverified community packages.
- For browser bots, a browser service. Use the `rpa-browser` image or a hosted browser service.
- For work queues, RPA Queue with a PostgreSQL database. The compose stack starts both.
- For desktop bots, RPA Control with a PostgreSQL database, and Windows Server 2019 or later machines.
- For repair, a chat model connected to the node.

**Install**

1. Install the node in n8n and run its setup command.
2. Add a browser for browser bots.
3. Add RPA Queue for work queues, and RPA Control and the Windows package for desktop bots.

[Install](docs/install/README.md) lists every component with its release and commands. If n8n cannot connect to the
browser, see [Where the browser runs](docs/install/README.md#where-the-browser-runs).

## Documentation

### Build a bot

| Page | Description |
|---|---|
| [Your first browser bot](docs/guides/browser-bot.md) | Build, approve and schedule a first browser bot |
| [Your first Windows desktop bot](docs/guides/desktop-bot.md) | Build a first bot in a Windows app, from install to an unattended run |
| [Record a bot](docs/guides/record-a-bot.md) | Record work in a Windows app with the RPA Recorder |
| [Move a bot](docs/guides/move-a-bot.md) | Import a bot from UiPath, a recording or Playwright code |
| [Many items and long work](docs/guides/long-work.md) | Run many items, or work that is longer than one run |
| [One bot, many accounts](docs/guides/many-accounts.md) | Sign in with many accounts from one approved bot |
| [AGENTS.md](AGENTS.md) | Rules and workflow for coding agents that build bots |

### Run the Windows machines

| Page | Description |
|---|---|
| [Windows guide](docs/install/windows.md) | Install, the bot user, the `rpa` command, upgrades and troubleshooting |
| [Windows fleet and the MSI](docs/install/windows-fleet.md) | Deploy the MSI with Intune or Configuration Manager |
| [Proxies](docs/install/windows-proxy.md) | Machines behind a proxy, and a pinned CA for RPA Control |
| [Domain bot users](docs/install/windows-domain.md) | Use an Active Directory domain user as the bot user |
| [No internet access](docs/install/offline-mirror.md) | Install and upgrade from a mirror inside an offline site |
| [Licensing note](docs/install/licensing.md) | Windows licensing questions for unattended automation |
| [Desktop support](docs/reference/desktop-support.md) | Tested desktop technologies and what a bot can do with each |

### Run the platform

| Page | Description |
|---|---|
| [Install](docs/install/README.md) | Requirements, and how to install each component |
| [RPA Queue: install](docs/install/rpa-queue.md) | The work queue service in the compose stack: a queue, n8n's credential, backup and upgrade |
| [RPA Control: install](docs/install/rpa-control.md) | Set up RPA Control with the compose stack, for desktop bots |
| [RPA Control on Kubernetes and Amazon ECS](docs/install/rpa-control-kubernetes.md) | Deploy with the Helm chart or the ECS module |
| [RPA Queue on Kubernetes](docs/install/rpa-queue-kubernetes.md) | Install the work queues with the Helm chart, beside the browser service |
| [RPA Queue on Amazon ECS](docs/install/rpa-queue-ecs.md) | Install the work queues with the ECS module, next to an n8n on ECS |
| [The RPA Control console](docs/install/rpa-control-console.md) | The admin console, single sign-on and roles |
| [Scaling](docs/guides/scaling.md) | What scales and what waits, what to do when n8n scales and the browser service or the Windows machines do not, the browser service on demand, and Windows pools that follow demand |
| [n8n operator reference](docs/reference/operator.md) | Install and upgrade the node, the setup command, queue mode and n8n settings |
| [Backup and restore](docs/reference/backup-and-restore.md) | What each store holds, and how to back it up and restore it |
| [Capacity](docs/reference/capacity.md) | Measured load numbers for sizing RPA Control, work queues and the browser service, and a burst on n8n in queue mode with bots at a fixed size |
| [Monitoring](docs/reference/monitoring.md) | The metrics, alert rules and a Grafana dashboard for the browser service, RPA Control and RPA Queue |
| [Compatibility](docs/reference/compatibility.md) | Supported n8n, browser, PostgreSQL and Windows versions |

### Review security

| Page | Description |
|---|---|
| [Architecture](docs/architecture.md) | Components, connections, and which component holds which key |
| [Security](docs/reference/security.md) | What a run may do, what approval covers, and where keys and secrets live |
| [Threat model](docs/reference/threat-model.md) | Trust boundaries, the main threats and the control for each |
| [Instance policy](docs/reference/instance-policy.md) | The approval keys and services an n8n instance trusts |
| [Audit events](docs/reference/audit-events.md) | The events RPA Control records and delivers to a SIEM |
| [AI data](docs/reference/ai-data.md) | What the node sends to a chat model |
| [RPA Control protocol](docs/reference/rpa-control-protocol.md) | The protocol between RPA Control, n8n and the Windows machines |
| [Limitations](docs/reference/limitations.md) | What the product does not do, and its limits |

### Reference

| Page | Description |
|---|---|
| [Steps](docs/reference/steps.md) | Every step and its fields |
| [Operations](docs/reference/operations.md) | The nine credentials, seventeen operations and the RPA Queue Trigger |
| [Errors](docs/reference/errors.md) | Error codes and what to do about each |
| [Templates](docs/reference/templates.md) | The workflows the package ships |
| [Changelog](CHANGELOG.md) | Release notes |

## Limitations

- **Self-hosted n8n only.** Requires n8n 2.45 or later in the 2.x line. n8n 3 is not supported.

- **Approval is a default, and a policy makes it a rule.** A workflow editor can turn **Require Signed Steps** off,
  and the quick operations run without approved steps. Set `signing.required` in the instance policy, with the keys
  that approve in `signing.trustedKeys`, and nothing writes without an approval made with one of those keys. It
  refuses Run Steps without one, and Fill and Submit Form. The quick operations that only read still run
  ([Instance policy](docs/reference/instance-policy.md#the-keys)).

- **Windows apps:** Citrix and other remote displays, Java Swing and AWT apps, on-screen text recognition and SAP GUI
  for Windows are not supported ([Desktop support](docs/reference/desktop-support.md#not-supported)).

- **The Windows package is not code-signed.** Verify `Get-Rpa.ps1` with `gh attestation verify` before you run it.

[All limitations](docs/reference/limitations.md) covers the fixed limits, RPA Control, signatures, agents, browsers
and secrets.

## Security

The [security reference](docs/reference/security.md) covers what a run may do, what signing and approval cover, and
the agent guards. Every endpoint of the browser service, RPA Queue and RPA Control asks for a credential, health and
metrics included.

Approval uses two credentials. **RPA Step Signing** holds the private key that approves steps. **RPA Step
Verification** holds the public keys that Run Steps checks. A workflow that holds only the verification credential
cannot approve steps.

Report a vulnerability privately as described in [SECURITY.md](SECURITY.md).

Third-party software and its licenses are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Contributing

This repository contains the engine, the node, the sample site, the browser image, RPA Queue and RPA Control, the
deployment files, the Windows package, and the guide and skill for coding agents.

[CONTRIBUTING.md](CONTRIBUTING.md) lists the tools you need, the test suites, the repository layout and the rules for
changes.

Licensed under [MIT](LICENSE).
