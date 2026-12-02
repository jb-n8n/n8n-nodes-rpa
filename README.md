# n8n-nodes-rpa: RPA for n8n

RPA is an n8n community node that drives a browser and Windows desktop apps the way a person would: it signs in,
clicks, types, reads values and tables, and downloads files. Together with n8n it can do the work of a UiPath or Power
Automate Desktop bot, including one that drives a Windows app. By default a bot runs only steps that a person reviewed
and approved, and a bot whose site or app changed can repair itself with an AI chat model, for a person to approve.

> **Version 0.2.0**: the node on npm, the browser image `ghcr.io/jb-n8n/rpa-browser:0.2.0` and the Windows package
> (GitHub Release `desktop-v0.2.0`). Self-hosted n8n only. A personal open-source project (MIT), not an official n8n
> product. What was tried and what was not: [Project status](#project-status).

## Who it is for

- **Teams moving bots off UiPath or Power Automate Desktop.** Import a UiPath project, a Chrome Recorder export,
  Playwright code or a recording of a Windows app, review what the import made, approve it, and run it from n8n.
  n8n's own nodes do the rest: schedules, Excel, email, HTTP calls, loops and decisions.
- **Coding agents that build bots through the n8n MCP server** (Claude Code, Codex and others). The agent writes the
  steps, checks them, tries them with every write blocked and sends them for approval; a person approves every bot.
  The agent starts at [AGENTS.md](AGENTS.md).

## What it replaces

| What your bot does today | How you do it here |
|---|---|
| Signs in to a website, with a one-time code | A **Site Login** credential and a `signIn` step: the password stays in n8n's credential store |
| Clicks, types and reads on a website | Browser steps, recorded with Chrome's Recorder or written as a step list |
| Clicks, types and reads in a Windows app | Desktop steps, recorded with the RPA Recorder on the Windows machine |
| Exports a report and saves the file | A `download` step (browser) or `expectFile` step (desktop) that returns the file to n8n, with checks on its name and columns |
| Runs on a schedule on a robot machine | An n8n Schedule Trigger. On Windows Server, nobody needs to be signed in |
| Excel, email, HTTP calls, loops and decisions | n8n's own nodes around the steps |
| Breaks when the screen changes | Browser and desktop steps can repair themselves with an AI chat model. A person approves every repair |

## Install

Four parts. You need the first two, a browser for browser bots, and the Windows package for desktop bots.

1. **The node.** In a self-hosted n8n (tried on 2.45.3): **Settings → Community nodes → Install**, package
   `n8n-nodes-rpa`. n8n must allow unverified community packages: a node that drives a browser cannot be verified, so
   n8n Cloud cannot run it. The GitHub Release `v0.2.0` carries the same tarball with a build attestation, and the
   [Operator guide](docs/reference/operator.md#install-the-node) has the image and queue-mode ways.
2. **The setup command**, once. Run where n8n runs, as n8n's user, it works through n8n's own command line and needs
   no API key. With n8n in Docker:
   `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`.
   Anywhere else (Node.js 22.12 or later), give the version of the node in your n8n and an n8n API key:
   `npx n8n-nodes-rpa@0.2.0 setup --url <n8n address>`. It makes the **RPA Step Signing** key and the import form
   **RPA: 5 Import a bot**, with the n8n owner (or `--approver <email>`) as its approver, and **RPA: 7 Agent entry**
   for coding agents.
   `--browser-url <ws-url>` (token in `RPA_BROWSER_TOKEN`) adds the browser, `--windows` a Windows machine,
   `--site-login "<name>"` the Site Login of your site; `npx n8n-nodes-rpa@0.2.0 setup --help` lists every option.
3. **A browser**, for browser bots. The node does not ship one: the image `ghcr.io/jb-n8n/rpa-browser:0.2.0` (from the
   `browser-v0.2.0` tag, with a build attestation), the compose stack in this repository, the browser the Windows
   package adds, or a hosted one such as Browserless ([Where the browser runs](#where-the-browser-runs)).
4. **The Windows package**, for desktop bots: from the GitHub Release `desktop-v0.2.0`, download `Get-Rpa.ps1`, check
   it with `gh attestation verify`, and run `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` as administrator on
   Windows Server 2019 or later. It installs the desktop runner, the RPA Recorder and the policy tool, and prints the
   **Connection Line** that `setup --windows` takes. It is not code-signed. Every step:
   [Windows guide](docs/install/windows.md).

## Quick start

A first browser bot on your computer, with the compose stack (n8n with the node, a browser and a sample site). You
need Docker with Compose and `openssl`:

```bash
git clone https://github.com/jb-n8n/n8n-nodes-rpa && cd n8n-nodes-rpa
test -f .env || printf 'BROWSER_TOKEN=%s\nN8N_ENCRYPTION_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
docker compose up --build -d
```

Open http://localhost:5678 and create the owner account. Then set up the import form, with the sample site's
**RPA Site Login**:

```bash
RPA_BROWSER_TOKEN="$(sed -n 's/^BROWSER_TOKEN=//p' .env)" docker compose exec -e RPA_BROWSER_TOKEN n8n /opt/n8n-rpa/node_modules/.bin/n8n-nodes-rpa setup --browser-url ws://browser:3000/ --sample-site
```

Open the address it prints, upload `docs/samples/sandbox-line-items.steps.json`, review its steps and choose
**Approve and sign**. Import the workflow file the form gives you into n8n and run it: it signs in to the sample site
and returns a report as a CSV file, with no AI model. Each step, and what to do when one fails:
[Your first browser bot](docs/guides/browser-bot.md).

## Ways in

### A browser bot

Record the work with Chrome's Recorder, write the steps, or let a chat model build the first version from a goal.
Upload it on the import form, approve it, and run the workflow the form gives you. Then a chat model can let it repair
itself when the site changes. Guide: [Your first browser bot](docs/guides/browser-bot.md).

### A Windows desktop bot

1. On Windows Server, run `.\Get-Rpa.ps1 -AllowFrom <n8n's IP address>` as administrator. It gives a **Connection Line**.
2. Set up n8n with one command: the **Import a bot** form, and the Windows machine from the line you paste, which it
   tests.
3. Record the work with the **RPA Recorder**, allow the app with one button, and choose **Show the file** (or
   **Open the import form**, when the Windows machine reaches n8n).
4. Upload the recording on the form, review the steps and approve them.
5. Import the workflow the form gives you, add the password, and run it.

Guides: [Your first Windows desktop bot](docs/guides/desktop-bot.md), [Record a bot](docs/guides/record-a-bot.md).

### Move a bot you already have

Upload a UiPath project, a Chrome Recorder export, Playwright code, an RPA recording, or steps you wrote on the import
form. Review what the import made, and what it left out, on the next page, approve it, and run the workflow it gives
you. Power Automate Desktop has no importer: the guide maps its actions to n8n nodes and steps.
Guide: [Move a bot](docs/guides/move-a-bot.md).

### With a coding agent

Connect the agent to n8n's MCP server with the owner's account, and give it the version of the node:
`npx n8n-nodes-rpa@0.2.0 guide` prints [AGENTS.md](AGENTS.md), and `guide --skill` the builder skill
([`skills/rpa-bot-builder/SKILL.md`](skills/rpa-bot-builder/SKILL.md)). The agent works through **RPA: 7 Agent
entry**, which the setup command made: it tries steps with every write blocked, sends them to **RPA: 3 Approve
steps** for a person to approve by email (or hands them to the person for the import form), and wires the workflow
around an approved bot. It never sees the approval link, and asks the person for what only they can do: credentials,
the Site Login's lists, an approval.

## How approval works

An import, a try or an AI repair makes a draft: before approval its steps run only with every browser write blocked,
and on Windows only in the desktop runner's limited repair and probe modes.
A person reviews every step on the import form (or in an approval email) and approves; **Sign Steps** then signs the
steps with the **RPA Step Signing** key, bound to their name, version, start site, Site Login and approver, and the bot
runs only steps whose signature matches. The approver must be on Sign Steps' **Approver Allowlist**. Details:
[Security](docs/reference/security.md#signing-and-approval).

## Self-healing

With a chat model on the RPA node, **AI Repair** on and a **Goal** in plain words, Run Steps repairs steps that no
longer find their control. The model finds the way in the same browser, or in the app's window on Windows, with
secrets masked; the engine turns what it did into steps and replays them in a fresh start with no model and no writes.
The repaired steps go to **RPA: 3 Approve steps** as the next version, and run once a person approves them. A failed
repair is not tried again until a new version is approved, the Goal changes or the person types a new **AI Repair
Reset Key**. Template **RPA: 2 Data feed** wires
this for a browser bot ([Part 2 of the browser guide](docs/guides/browser-bot.md#part-2-let-it-repair-itself)); for
desktop bots see [When the app changes](docs/guides/desktop-bot.md#when-the-app-changes). What it may and may not do:
[AI Repair](docs/reference/steps.md#ai-repair).

## Where the browser runs

The node does not ship a browser. The **RPA Browser** credential points at one:

| Browser | When |
|---|---|
| The compose stack in this repository (`ws://browser:3000/`) | Trying it out ([browser bot guide](docs/guides/browser-bot.md)) |
| The browser the Windows package adds with `-WithBrowser` | Bots on that Windows machine ([Windows guide](docs/install/windows.md)) |
| The `rpa-browser` image (`ghcr.io/jb-n8n/rpa-browser:0.2.0`), on Docker, Kubernetes or Amazon ECS | Production ([Kubernetes](docs/deploy/kubernetes.md), [Amazon ECS](docs/deploy/aws-ecs.md)) |
| A hosted browser such as Browserless | No browser to run yourself |

If n8n cannot connect, start the compose stack's browser with `docker compose up -d browser`, or on a Windows machine
run `rpa status` there, in an administrator PowerShell: `& "C:\Program Files\RPA Runner\rpa.cmd" status`. Every option, the token gate, TLS and version matching:
[Operator guide](docs/reference/operator.md#where-the-browser-runs).

## Where things live

| Page | What it covers |
|---|---|
| [Your first browser bot](docs/guides/browser-bot.md) | From nothing to a first browser bot, then one that repairs itself |
| [Your first Windows desktop bot](docs/guides/desktop-bot.md) | Install, connect, record, approve and run |
| [Record a bot](docs/guides/record-a-bot.md) | The RPA Recorder, stage by stage |
| [Move a bot](docs/guides/move-a-bot.md) | UiPath, recordings, Playwright code, step documents, Power Automate Desktop |
| [One bot, many accounts](docs/guides/many-accounts.md) | One Site Login, one approval and one workflow for every account of a site |
| [AGENTS.md](AGENTS.md) | For coding agents: the rules, the agent entry, the `n8n-nodes-rpa` command, the recipe |
| [Windows guide](docs/install/windows.md) | For the administrator: install, sign-in modes, the `rpa` command, allowing apps, upgrades, failures |
| [Operations](docs/reference/operations.md) | Each node operation and its fields |
| [Steps](docs/reference/steps.md) | Every browser and desktop step, locators, conditions, sign-in, AI repair |
| [Templates](docs/reference/templates.md) | The workflow templates and the Data Tables |
| [Errors](docs/reference/errors.md) | Error codes and messages, and what to do |
| [Security](docs/reference/security.md) | What a run may do, signing, approval, agents, secrets, accepted risks |
| [Operator guide](docs/reference/operator.md) | Installing the node, the browser service, queue mode |
| [Deploying the browser](docs/deploy/kubernetes.md) | Kubernetes and EKS, and [Amazon ECS](docs/deploy/aws-ecs.md) |
| [Licensing note](docs/install/licensing.md) | What Microsoft's terms say about unattended automation on Windows |
| [Third-party licences](THIRD-PARTY-NOTICES.md) | The software by others in the two Windows zips, the browser image and the npm package, with its licences (each zip carries its own part and the licence texts) |
| [Changelog](CHANGELOG.md) | What changed, and [Upgrading from 0.1.0](CHANGELOG.md#upgrading-from-010) |

## Security

What a run may do, what signing and approval cover, the agent guards and the accepted risks are in the
[security reference](docs/reference/security.md); report a vulnerability privately as [SECURITY.md](SECURITY.md)
describes.

## Project status

What exists:
- The node with nine operations and six credentials, six workflow templates plus a hello-world, and the
  `n8n-nodes-rpa` command (setup, and offline commands for coding agents).
- The Windows package: the desktop runner, the browser, the RPA Recorder, the policy tool and a one-command installer.
- End-to-end runs on a real n8n and a real Windows Server 2022: a recorded desktop bot from install to a scheduled run,
  a browser bot through the import form, the self-healing data feed against the sample site, and a coding agent that
  builds, tries and sends bots for approval through the n8n MCP.
- A security review of the browser engine, the node and the compose stack ([report](docs/security-review.md)). The
  desktop runner, the recorder, the Windows installer, the import form and the agent toolkit came later and are not in
  that report.

Known limits:
- **Self-hosted n8n only.** n8n Cloud runs only verified community nodes, and a node that drives a browser cannot be
  verified.
- **n8n versions:** tried on n8n 2.45.3 only. Other versions, 2.47 among them, were not tried. The n8n MCP's tool
  names in AGENTS.md are n8n 2.45's.
- **The Windows package is not code-signed.** Check `Get-Rpa.ps1` with `gh attestation verify` before it runs.
- **Windows:** tested on Windows Server 2022 (CI also installs it on Windows Server 2025). Windows 10 and 11 were not
  tested. The recorder was tried on WinForms and Win32 apps only, not on WPF apps or apps that show WebView2.
- **n8n connects in to the Windows machine.** The machine never dials out to n8n, so n8n must reach it on the runner's port. Where it cannot, a private network or tunnel between them is needed. The product does not run one, and the Windows guide has a recipe ([When n8n cannot reach this machine](docs/install/windows.md#when-n8n-cannot-reach-this-machine)).
- **Desktop steps** have no replay before an import's approval, no loops and no right-click, scroll or drag
  ([Steps](docs/reference/steps.md#desktop-steps)). Their AI repair was tried on the ERP Demo sample app only, and
  its screenshots with one chat model (Anthropic) only.
- **AI-built and AI-repaired steps** read record IDs only (browser), and AI repair does not write.
- **An agent connected as the owner can sign.** That it never signs is a rule it is told to keep, with guards that
  make a self-approval harder and visible, not a lock. For approval the agent cannot get around, connect the MCP as
  another n8n member ([Security](docs/reference/security.md#agents-and-the-n8n-mcp)).
- **A remote browser looks names up itself**, so a name whose answer changes can lead it to an address on its own
  network: limit the browser's network ([Names a remote browser looks up](docs/reference/security.md#names-a-remote-browser-looks-up)).
- **Queue mode** (several n8n workers): the version 2 node's switch that shares the login breaker through RPA Redis
  was tried in unit tests only. The setup command without an API key refuses queue mode: use the API key way there.
- **The setup command without an API key** passes n8n's data through `/dev/shm`, which Docker makes 64 MB by default.
  On a large n8n it stops before it writes anything and names the API key way. It was not tried on a large n8n.
- **The import form's address** assumes n8n's default form addresses (`/form/`). With `N8N_ENDPOINT_FORM` or
  `N8N_ENDPOINT_FORM_WAITING` changed, the address the setup command prints is wrong.
- **Approval emails** were checked in Mailpit only. How Outlook and Gmail show them was not tried.
- **No equivalent** for SAP GUI for Windows, Citrix, image or text recognition on the screen, or Java apps.

## Development

You need Node.js 22.12 or later (22.18 or later to build the workflow patterns), pnpm 10.32.1, Docker with Compose,
and a local Chromium for the engine tests (`npx playwright@1.63.0 install chromium`).

```bash
pnpm install
pnpm -r build
pnpm test
```

The repository holds the engine (`packages/engine`), the node (`packages/n8n-nodes-rpa`), the sample site
(`sandbox/portal`), the browser image (`images/browser`), the deployment files (`deploy/`), the Windows package
(`desktop/`), and the guide and skill for coding agents (`AGENTS.md`, `skills/`). [CONTRIBUTING.md](CONTRIBUTING.md)
has the rest: every suite, the layout and the rules for changes.
