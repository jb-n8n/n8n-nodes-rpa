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
  it for a free machine from a pool (a named group of machines). On this path no machine opens an inbound port, and
  nobody needs to be signed in to the machine.
- **Work queues.** Add items to a queue in RPA Control, and the **RPA Queue Trigger** starts a workflow for each one.
  An item that failed after it may have saved or sent something waits for a person instead of running again.
- **Approval before a run.** A person approves each version of a bot's steps, and the node checks the approval before
  it runs them. That check is on by default, and an [instance policy](docs/reference/instance-policy.md) can require
  it for every workflow. Approvals are signed with a key pair, and the workflows that run bots hold only its public key.
- **Repair with a check.** When a page or a window changed, a chat model repairs the steps, the engine runs the
  repaired steps again from a fresh start with every step that saves or sends held back, and a person approves the
  result as the next version.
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
and approve bots on, and the sample site's sign-in as an n8n credential (**RPA Site Login**):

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

- **A person** approves each version of a bot, on the import form or by email.
- **n8n** holds the RPA node, the RPA Queue Trigger, the credentials, and two Data Tables (n8n's built-in tables): the
  bots' approved steps and their run log. The setup command makes the import form and the two workflows it needs; the
  others, approval by email among them, are templates you import ([Templates](docs/reference/templates.md)).
- **The chat model** repairs steps when a site or app changed; the repaired steps go to a person as the next version.
- **The browser service** runs Chromium behind a token check. The **RPA Browser** credential holds its address and token.
- **RPA Control** has one `https://` address for machines and n8n, its own PostgreSQL, and an admin listener. n8n's
  **RPA Control** credential holds a client key that reaches only the pools and queues it was made for.
- **The Windows machines** run the desktop runner and the RPA Supervisor, a Windows service that dials out to RPA
  Control with a key made on the machine and signs the bot user in for each run.
- **The direct connection** is the other way, for one machine on n8n's network: n8n connects to its runner on TCP 8765
  with the **Connection Line** the installer prints. That machine opens an inbound port.

Every part, the keys each one holds and how a run, an approval and a work queue item go: [Architecture](docs/architecture.md).

## Requirements

- A **self-hosted n8n** 2.45 or later ([Compatibility](docs/reference/compatibility.md)), in the 2.x line, that allows
  unverified community packages. n8n Cloud cannot run this node: it depends on `playwright-core`, which n8n's
  verification does not allow.
- For browser bots: a **browser service**: the `rpa-browser` image, this repository's compose stack, or a browser
  service of a provider that speaks the Playwright protocol.
- For desktop bots through RPA Control: **Windows Server 2019 or later**, and RPA Control with a **PostgreSQL**
  database (16 to 18 tested), a **DNS name** and a **certificate** that the machines and n8n trust.
- For one machine on the direct connection: Windows Server 2019 or later, or Windows 10 or 11 with automatic sign-in or
  a person signed in, which n8n reaches on TCP 8765.
- For repair: a **chat model** connected to the node.

## Install

You need the first two parts, then a browser for browser bots, or RPA Control and the Windows package for desktop bots.

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. The GitHub Release
   `v0.3.0` carries the same tarball with a build attestation, and the
   [n8n operator reference](docs/reference/operator.md#install-the-node) covers installing it in a Docker image and in queue mode.
2. **The setup command**, once and after each upgrade. Run where n8n runs, as n8n's user, it needs no API key. With
   n8n in Docker: `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.
   From anywhere else (Node.js 22.12 or later), and always when n8n runs in queue mode, with an n8n API key:
   `npx n8n-nodes-rpa@0.3.0 setup --url <n8n address>`.
   It makes the key pair (**RPA Step Signing** and **RPA Step Verification**), the import form
   **RPA: Import and approve a bot**, **RPA: Approved steps** and **RPA: Coding agent access**. Add `--browser-url <ws-url>` for the browser, or
   `--control <url> --control-key-file <file> --control-pool <pool>` for RPA Control ([The setup command](docs/reference/operator.md#the-setup-command)).
3. **A browser**, for browser bots: the image `ghcr.io/jb-n8n/rpa-browser:0.3.0` (from the `browser-v0.3.0` tag, with a
   build attestation), the compose stack, or a hosted one ([Where the browser runs](#where-the-browser-runs)).
4. **RPA Control**, for desktop bots: the image `ghcr.io/jb-n8n/rpa-control:0.3.0`. In the compose stack, once its
   secret files and certificate are made, `docker compose --profile desktop up --build -d` adds it and its PostgreSQL
   ([Desktop bots through RPA Control](docs/install/rpa-control.md));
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

1. Start RPA Control, and make an enrollment token (it lets one machine join a pool) and a client key for n8n
   ([the commands](docs/install/rpa-control.md#5-make-an-enrollment-token)).
2. On Windows Server, run `.\Get-Rpa.ps1 -ControlUrl https://rpa.example.com -EnrollmentTokenFile .\token.txt` as
   administrator. The machine enrolls in the pool and dials out.
3. Set up n8n with one command: the import form, and the RPA Control credential (`setup --control`).
4. Record the work with the **RPA Recorder**, allow the app with one button, and choose **Show the file**.
5. Upload the recording on the form, read the steps and approve them.
6. Import the workflow the form gives you. Its Run Steps node comes with **Desktop Connection** set to
   **Through RPA Control**, **Machine or Pool** to **A Pool** and your pool in **Pool Name** (`setup --control-pool`).
   Put the app's password in an **RPA Secret Variables** credential, as the form's last page says, and run it.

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

- **Self-hosted n8n 2.45 or later, in the 2.x line**, not n8n 3 or n8n Cloud.
- **Approval is a default, and a policy makes it a rule.** A workflow editor can turn **Require Signed Steps** off on
  a Run Steps node, and the quick operations (Fill and Submit Form and the others) run without approved steps. The
  instance policy's `signing.required` refuses both ([Instance policy](docs/reference/instance-policy.md#the-keys));
  with it, a desktop bot whose window changed stops instead of repairing itself.
- **Approvals made with 0.2's shared key (HMAC) are accepted until 2027-06-30.** A workflow that holds that key can
  approve; [upgrading from 0.2.0](CHANGELOG.md#upgrading-from-020) moves a bot to the key pair.
- **Windows apps:** Citrix and other remote displays, Java Swing and AWT apps, on-screen text recognition and SAP GUI
  for Windows have no equivalent; a bot runs on the desktop of a bot user of its own. The recorder is verified on
  WinForms and Win32 apps; the runner drives WPF and WebView2 apps with gaps ([Desktop support](docs/reference/desktop-support.md#not-supported)).
  Desktop steps have no loops, right-click, scroll, drag, hover or screenshot step, and drive one app per run
  ([Steps](docs/reference/steps.md#desktop-steps)).
- **Windows 10 and 11:** the package does not sign a bot user in unattended there, and so offers no RPA Control: bots
  run on the direct connection. A machine on the 0.2 package does not connect through RPA Control either.
- **Fixed limits:** a run of Run Steps lasts at most 10 minutes, the wait for a free machine included. A work queue
  grants a lock of at most 3,600 s, tries an item 3 times and keeps it 30 days; none of the three has a setting.
- **RPA Control** runs as one replica or two, and only one serves at a time. The chart brings no database. The compose
  stack does not offer the console; the Amazon ECS module has no console settings and cannot set
  `RPA_CONTROL_TLS_POST_QUANTUM=require`. Machines and n8n use one `https://` address, with a certificate both trust.
  The capacity page measured 1,000 simulated machines on one host, not real Windows machines.
- **Signatures are not post-quantum:** approvals are Ed25519, a machine's identity is ECDSA P-256
  ([Post-quantum cryptography](docs/reference/security.md#post-quantum-cryptography)).
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.
- **An agent connected to the MCP as the n8n owner can sign.** Guards make a self-approval harder and visible. To
  keep approval out of an agent's reach, connect the MCP as another n8n member and keep the signing key and the
  approval workflows in a project that member cannot open ([Security](docs/reference/security.md#agents-and-the-n8n-mcp)).
- **A remote browser looks names up itself**: limit the browser's network
  ([Names a remote browser looks up](docs/reference/security.md#names-a-remote-browser-looks-up)).
- **External secrets** (a `$secrets` reference in the RPA Site Login's Username, Password and TOTP Secret) need n8n's
  Enterprise plan; the first use on a worker is a manual check ([Security](docs/reference/security.md#secrets-from-an-external-secrets-store)).

## Security

What a run may do, what signing and approval cover, and the agent guards are in the
[security reference](docs/reference/security.md). **RPA Step Signing** holds the private key that approves;
**RPA Step Verification** holds the public keys that Run Steps checks, so a workflow that holds only that credential
cannot approve. Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes. Third-party software and its
licences: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Contributing

The repository holds the engine (`packages/engine`), the node (`packages/n8n-nodes-rpa`), the sample site
(`sandbox/portal`), the browser image (`images/browser`), RPA Control (`images/control`), the deployment files
(`deploy/`), the Windows package (`desktop/`), and the guide and skill for coding agents (`AGENTS.md`, `skills/`).
You need Node.js 22.12 or later (22.20 or later for RPA Control), pnpm 10.32.1 and Docker with Compose; then
`pnpm install`, `pnpm -r build` and `pnpm test`. [CONTRIBUTING.md](CONTRIBUTING.md) has every suite and what it needs,
the layout and the rules for changes. License: [MIT](LICENSE).
