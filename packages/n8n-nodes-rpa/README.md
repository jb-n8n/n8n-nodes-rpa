# n8n-nodes-rpa

RPA for self-hosted [n8n](https://n8n.io): a community node that drives a browser and Windows desktop apps the way a
person would. It signs in, clicks, types, reads values and tables, and downloads files. Together with n8n's own nodes
it does the work of a UiPath or Power Automate Desktop bot.

- **Bring your bots over** from UiPath, Chrome Recorder, Playwright code or a recording of a Windows app, or build new
  ones.
- **Approve before anything runs.** A person reviews every step and approves it; the node runs only signed steps.
- **Self-healing.** When a site or app changes, an AI chat model repairs the steps, and you approve the new version.
- **Coding agents welcome.** Claude Code, Codex and other agents can build bots through the n8n MCP server.

Documentation, guides and the source: **https://github.com/jb-n8n/n8n-nodes-rpa**. An open-source project (MIT), not
an official n8n product.

## Requirements

- A **self-hosted n8n** 2.45 or later, in the 2.x line, that allows community packages. n8n Cloud runs only verified
  community nodes, and a node that drives a browser cannot be verified.
- A **browser service** for browser bots, and a **Windows Server 2019 or later** machine for desktop bots.

## Install

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. To install from the GitHub
   Release tarball or in queue mode, see the
   [Operator guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/operator.md#install-the-node).
2. **The setup command**, once, at the node's version. Where n8n runs, as n8n's user, it needs no API key (with n8n in
   Docker: `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs
   setup`). From anywhere else, with an n8n API key: `npx n8n-nodes-rpa@0.2.0 setup --url <n8n address>`. It makes the
   **RPA Step Signing** key, the import form **RPA: Import and approve a bot** and **RPA: Coding agent access**; `setup
   --help` lists its options (`--browser-url`, `--windows`, `--site-login` and more).
3. **A browser**, for browser bots: point the **RPA Browser** credential at the `rpa-browser` image
   (`ghcr.io/jb-n8n/rpa-browser:0.2.0`, from the `browser-v0.2.0` tag), a hosted endpoint such as Browserless, or the
   browser the Windows package installs.
4. **The Windows package**, for desktop bots: `Get-Rpa.ps1` from the GitHub Release `desktop-v0.2.0`, checked with
   `gh attestation verify` and run as administrator
   ([Windows guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/install/windows.md)).

## Get started

- **A browser bot**: [Your first browser bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/guides/browser-bot.md)
- **A Windows desktop bot**: [Your first Windows desktop bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/guides/desktop-bot.md)
- **Move a bot you already have** (UiPath, a recording, Playwright code, Power Automate Desktop):
  [Move a bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/guides/move-a-bot.md)
- **With a coding agent** through the n8n MCP server: the package ships `AGENTS.md` and the builder skill
  `skills/rpa-bot-builder/SKILL.md`. `npx n8n-nodes-rpa@0.2.0 guide` prints the guide, and
  `npx n8n-nodes-rpa@0.2.0 help` lists the offline commands (`steps check`, `explain`, `workflow new` and more).
- **How it fits together**: [Architecture](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/architecture.md)

## How approval and self-repair work

A bot is a list of steps. Before approval, an import, a try or an AI repair runs its steps only with every browser
write blocked, and on Windows only in the desktop runner's limited repair and probe modes. A person reviews every step
on the import form (or in an approval email) and approves; **Sign Steps** then signs them with the **RPA Step Signing**
key, and **Run Steps** runs only steps whose signature matches. With a chat model and **AI Repair** on, Run Steps
repairs steps that no longer find their control, proves them in a fresh start, and sends them for approval as the next
version.

## Operations

Screenshot, Get Page, Save as PDF, Extract Data, Fill and Submit Form and Download File take a URL and one or two
fields. **Run Steps** runs a signed list of browser or desktop steps, and can repair them with an AI chat model when a
site or an app changes. **Import Steps** turns a recording, code or a UiPath project into steps for approval, and
tries steps for a coding agent. **Sign Steps** signs them once a person approved them. **List Machines** lists the Windows machines of RPA Control. Reference:
[Operations](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/operations.md),
[Steps](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/steps.md),
[Errors](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/errors.md).

## The workflows that come with the package

RPA is a node plus a few n8n workflows, shipped in the package's `templates/` folder (also in the repository's
[`packages/n8n-nodes-rpa/templates`](https://github.com/jb-n8n/n8n-nodes-rpa/tree/v0.2.0/packages/n8n-nodes-rpa/templates)).
Some parts can only be workflows: n8n lets only its own Data Table nodes write to Data Tables, passes a person's n8n
sign-in only to its own form nodes, and shows agents only workflows through its MCP. So these parts are workflows, and
the node depends on them. The setup command installs and updates the ones it needs; import the others yourself.

| Workflow | Role | What it does |
|---|---|---|
| RPA: Import and approve a bot | **Required.** Installed by setup | A form: upload a bot, review and approve it, download the workflow that runs it |
| RPA: Approved steps | **Required.** Installed by setup | Returns a bot's approved steps to the workflows that run it |
| RPA: Approve by email | **Required for approval by email** (self-repair and coding agents use it) | Emails the evidence, waits for a person, signs the steps |
| RPA: Coding agent access | Installed by setup; used only by coding agents | What a coding agent calls through the n8n MCP: try steps, send them for approval, see what is approved |
| RPA: One-time sign-in code | Only for sites that send a one-time code | Gives a sign-in its code: from an email, an authenticator app on Windows, or typed by a person |
| RPA: Operations | Optional, `setup --alerts <email>` | Alerts by mail and the daily clean-up of the two Data Tables |
| RPA example: Scheduled bot with self-repair | Example | Runs approved steps on a schedule, and repairs them with AI when the site changes |
| RPA example: Connection check, RPA example: Hello world | Examples | A first screenshot of your site, or of the sample site |

Keep the required workflows in place and up to date: run the setup command again after you upgrade the node. The
scheduled bot example and the approval-by-email workflow work together: after an upgrade from 0.1.0, import both again
([Upgrading from 0.1.0](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/CHANGELOG.md#upgrading-from-010)).

## Security and support

What a run may do, how signing and approval work, and the agent guards:
[Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/docs/reference/security.md). Limitations:
[README](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/README.md#limitations). Support is best effort, through
[GitHub issues](https://github.com/jb-n8n/n8n-nodes-rpa/issues). Report vulnerabilities as
[SECURITY.md](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/SECURITY.md) describes. Changes:
[CHANGELOG](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/CHANGELOG.md). License:
[MIT](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.2.0/LICENSE).
