# RPA for n8n

RPA for n8n is robotic process automation as an n8n community node. A bot signs in to a website or a Windows desktop
app the way a person would: it clicks, types, reads values and tables, and downloads files. Use it for the systems that
have no API. A bot is a short list of **steps** that a person reads and approves; by default the node refuses to run
steps that carry no approval. When a page or a window changes, a chat model can repair the steps, and a person
approves the repair.

> **Version 0.3.0**, for self-hosted n8n 2.45 or later. An open-source project (MIT), not an official n8n product.
> Its parts: the node on npm (`n8n-nodes-rpa`), the images `ghcr.io/jb-n8n/rpa-browser:0.3.0` and
> `ghcr.io/jb-n8n/rpa-control:0.3.0`, and the Windows package (GitHub Release `desktop-v0.3.0`).

The steps are a JSON document. You record them, import them from another tool, or write them:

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

A step finds its target as a person does, by a label or a button's name, and says what it is for. The user name and
the password are not in the steps: they come from an n8n credential. The **RPA** node runs the steps, and n8n's own
nodes do the rest of the work: Excel, email, HTTP calls, loops and decisions.

## What you can do

- **Browser bots.** Sign in to a website (with a one-time code too), click, type, read tables and download files.
- **Windows desktop bots.** Your Windows Server machines dial out to **RPA Control**, a service you run, and n8n asks
  it for a free machine from a pool (a named group of machines). No machine opens an inbound port, and nobody needs to
  be signed in to it.
- **Work queues.** Add items to a queue in RPA Control, and the **RPA Queue Trigger** starts a workflow for each one.
  An item that failed after it may have saved or sent something waits for a person instead of running again.
- **Approval before a run.** A person approves each version of a bot's steps, and the node checks the approval first.
  That check is on by default, and an [instance policy](docs/reference/instance-policy.md) can require it for every workflow.
- **Repair with a check.** When a page or a window changed, a chat model repairs the steps; they run again from a
  fresh start with every step that saves or sends held back, and a person approves the result as the next version.
- **Bring the bots you have.** Import a UiPath project, a Chrome Recorder export, Playwright code or a recording made
  with the RPA Recorder ([Move a bot](docs/guides/move-a-bot.md)).

## Quick start

Try a first browser bot on your computer: this repository's compose stack starts n8n with the node, a browser and a
sample site. You need Docker with Compose and `openssl`:

```bash
git clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa
test -f .env || printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
docker compose up --build -d
```

Open http://localhost:5678 and create the owner account. Then run the setup command, which makes the form you import
and approve bots on, and the sample site's sign-in as an n8n credential (**RPA Site Login (sample site)**):

```bash
RPA_BROWSER_TOKEN="$(sed -n 's/^BROWSER_TOKEN=//p' .env)" docker compose exec -e RPA_BROWSER_TOKEN n8n node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup --browser-url ws://browser:3000/ --sample-site
```

Open the address it prints, upload `docs/samples/sandbox-line-items.steps.json`, read its steps and choose
**Approve and sign**. Import the workflow file the form gives you into n8n and run it: it signs in to the sample site
and returns a report as a CSV file. Each step, and what to do when one fails: [Your first browser bot](docs/guides/browser-bot.md).

## How it works

```mermaid
graph LR
  PERSON["A person"]
  subgraph N8N["n8n"]
    NODE["RPA node"]
    TRIG["RPA Queue Trigger"]
  end
  MODEL["Chat model"]
  BROWSER["Browser service"]
  CTRL["RPA Control"]
  SITES["Websites"]
  WIN["Windows Server machines"]
  PG[("PostgreSQL")]
  SIEM["Your SIEM"]
  PERSON -- "approves every version" --> NODE
  NODE -- "repairs" --> MODEL
  NODE -- "token" --> BROWSER
  BROWSER --> SITES
  NODE -- "client key" --> CTRL
  TRIG -- "client key" --> CTRL
  CTRL ~~~ WIN
  WIN -- "dial out on 443, machine key" --> CTRL
  CTRL --> PG
  CTRL -- "signed audit events" --> SIEM
  SIEM ~~~ PAD[" "] ~~~ PAD2[" "]
  style PAD fill:none,stroke:none
  style PAD2 fill:none,stroke:none
```

Every part, the keys each one holds and how a run, an approval and a work queue item go: [Architecture](docs/architecture.md).

## Requirements and install

RPA for n8n needs a **self-hosted n8n** 2.45 or later ([Compatibility](docs/reference/compatibility.md)), in the 2.x
line, that allows unverified community packages; n8n Cloud cannot run it. You install the node and run its setup
command, then add a browser for browser bots, or RPA Control and the Windows package for desktop bots. Every part, its
release and its commands: [Install](docs/install/README.md). When n8n cannot connect to the browser:
[Where the browser runs](docs/install/README.md#where-the-browser-runs).

## Documentation

- **Build a bot:** [Your first browser bot](docs/guides/browser-bot.md), [Your first Windows desktop bot](docs/guides/desktop-bot.md),
  [Record a bot](docs/guides/record-a-bot.md), [Move a bot](docs/guides/move-a-bot.md), [Many items and long work](docs/guides/long-work.md),
  [One bot, many accounts](docs/guides/many-accounts.md), [AGENTS.md](AGENTS.md) for coding agents.
- **Run the Windows machines:** [Windows guide](docs/install/windows.md), [Windows fleet and the MSI](docs/install/windows-fleet.md),
  [Proxies](docs/install/windows-proxy.md), [Domain bot users](docs/install/windows-domain.md), [No internet access](docs/install/offline-mirror.md),
  [Licensing note](docs/install/licensing.md), [Desktop support](docs/reference/desktop-support.md).
- **Run the platform:** [Install](docs/install/README.md), [Desktop bots through RPA Control](docs/install/rpa-control.md),
  [RPA Control on Kubernetes and Amazon ECS](docs/install/rpa-control-kubernetes.md), [The RPA Control console](docs/install/rpa-control-console.md),
  [n8n operator reference](docs/reference/operator.md), [Backup and restore](docs/reference/backup-and-restore.md),
  [Capacity](docs/reference/capacity.md), [Compatibility](docs/reference/compatibility.md).
- **Review security:** [Architecture](docs/architecture.md), [Security](docs/reference/security.md), [Threat model](docs/reference/threat-model.md),
  [Instance policy](docs/reference/instance-policy.md), [Audit events](docs/reference/audit-events.md), [AI data](docs/reference/ai-data.md),
  [RPA Control protocol](docs/reference/rpa-control-protocol.md), [Limitations](docs/reference/limitations.md).

Reference: [steps](docs/reference/steps.md), [errors](docs/reference/errors.md), [templates](docs/reference/templates.md),
and [operations](docs/reference/operations.md): eight credentials, sixteen operations and the RPA Queue Trigger.
What changed: [Changelog](CHANGELOG.md), and [upgrading from 0.2.0](CHANGELOG.md#upgrading-from-020).

## Limitations

- **Self-hosted n8n 2.45 or later, in the 2.x line**, not n8n 3 or n8n Cloud.
- **Approval is a default, and a policy makes it a rule.** A workflow editor can turn **Require Signed Steps** off, and
  the quick operations run without approved steps; the instance policy's `signing.required` refuses both ([Instance policy](docs/reference/instance-policy.md#the-keys)).
- **Windows apps:** Citrix and other remote displays, Java Swing and AWT apps, on-screen text recognition and SAP GUI
  for Windows have no equivalent ([Desktop support](docs/reference/desktop-support.md#not-supported)).
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.

[All limitations](docs/reference/limitations.md): the fixed limits, RPA Control, signatures, agents, browsers and secrets.

## Security

What a run may do, what signing and approval cover, and the agent guards are in the
[security reference](docs/reference/security.md). **RPA Step Signing** holds the private key that approves;
**RPA Step Verification** holds the public keys that Run Steps checks, so a workflow that holds only that credential
cannot approve. Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes. Third-party software and its
licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Contributing

The repository holds the engine, the node, the sample site, the browser image, RPA Control, the deployment files, the
Windows package, and the guide and skill for coding agents. [CONTRIBUTING.md](CONTRIBUTING.md) has the tools you need,
every suite, the layout and the rules for changes. License: [MIT](LICENSE).
