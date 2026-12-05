# n8n-nodes-rpa

**For:** everyone who installs the node from npm. **What:** what the package holds, how to install it, and its
credentials and operations.

RPA (robotic process automation) for self-hosted [n8n](https://n8n.io): a community node that drives a browser and
Windows desktop apps the way a person would. It signs in, clicks, types, reads values and tables, and downloads files.
A person approves a bot's steps, and by default the node refuses to run steps that carry no approval. A bot whose site
or app changed can repair itself with an AI chat model, for a person to approve. Two services of this project work
beside n8n. RPA Queue holds the work queues. RPA Control connects the Windows machines, so that n8n never connects to
them.

Documentation, guides and the source: **https://github.com/jb-n8n/n8n-nodes-rpa**. An open-source project (MIT), not
an official n8n product.

## Requirements

- A **self-hosted n8n** 2.45 or later, in the 2.x line, that allows unverified community packages. The node depends
  on `playwright-core`, so it cannot be a verified community node.
- For browser bots, a **browser service**: the `rpa-browser` image or a hosted browser.
- For work queues, **RPA Queue** (the image `ghcr.io/jb-n8n/rpa-queue`, released with `rpa-browser` under the same
  version).
- For desktop bots, Windows Server 2019 or later machines that dial out to **RPA Control** (the image
  `ghcr.io/jb-n8n/rpa-control:0.3.0`), or one machine that n8n reaches directly, with its runner on TCP 8765.

## Install

1. **The node.** In n8n: **Settings → Community nodes → Install**, package `n8n-nodes-rpa`. To install from the GitHub
   Release tarball or in queue mode, see the
   [n8n operator reference](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/operator.md#install-the-node).
2. **The setup command**, once at the node's version, and again after each upgrade. Where n8n runs, as n8n's user, it
   needs no API key (with n8n in Docker:
   `docker exec -it <n8n container> node /home/node/.n8n/nodes/node_modules/n8n-nodes-rpa/dist/setup.mjs setup`). From
   anywhere else, with an n8n API key: `npx n8n-nodes-rpa@0.3.0 setup --url <n8n address>`. It makes the key pair
   (**RPA Step Signing** and **RPA Step Verification**) and the workflows the node needs, among them the import form
   **RPA: Import and approve a bot**. `setup --help` lists its options (`--browser-url`, `--control`, `--queue`,
   `--windows` and more).
3. **A browser**, for browser bots: point the **RPA Browser** credential at the `rpa-browser` image
   (`ghcr.io/jb-n8n/rpa-browser:0.3.0`, from the `browser-v0.3.0` tag), or a hosted endpoint.
4. **RPA Queue**, for work queues, with the compose stack, the Helm chart or on Amazon ECS. New work queues and their
   client keys are made in RPA Queue. A workflow saved on 0.3.0 keeps the RPA Control credential on its queue nodes and works unchanged.
5. **RPA Control and the Windows package**, for desktop bots: RPA Control with the compose stack, the Helm chart or on
   Amazon ECS ([RPA Control: install](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/install/rpa-control.md)),
   then `Get-Rpa.ps1 -ControlUrl <address> -EnrollmentTokenFile <file>` from the GitHub Release `desktop-v0.3.0`,
   checked with `gh attestation verify` and run as administrator, or the MSI for many machines
   ([Windows guide](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/install/windows.md)).

## Credentials

| Credential | What it holds |
|---|---|
| **RPA Browser** | Where the browser runs: a browser server, a Chrome DevTools Protocol endpoint, or a local Chromium for development, with its address and token |
| **RPA Site Login** | A site's username, password and TOTP secret, and the sites, pages and forms a run may use with them |
| **RPA Secret Variables** | Passwords and other secrets the steps type as `{{var.name}}`, masked in every output, and the apps or sites they may be typed into |
| **RPA Step Signing** | The Ed25519 private key that signs approved steps (or a 0.2 HMAC key). Keep it with the approvals |
| **RPA Step Verification** | The public keys Run Steps checks approvals with, the versions that are revoked, and an optional 0.2 HMAC key |
| **RPA Control** | RPA Control's address, a client key for some of its pools (and of the queues RPA Control made on 0.3.0), and an optional CA certificate |
| **RPA Queue** | RPA Queue's address, a client key for some of its work queues, and an optional CA certificate |
| **RPA Desktop Runner** | The direct connection to one Windows machine: the Connection Line (address, token and certificate fingerprint) |
| **RPA Redis** | Redis or Redis Sentinel, for the login breaker and the run lock in queue mode |

A workflow that runs bots needs RPA Step Verification, not RPA Step Signing: it can check an approval and cannot make
one ([Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/security.md#signing-and-approval)).

## Operations

The **RPA** node has sixteen operations.

| Group | Operation | What it does |
|---|---|---|
| Browser | **Screenshot** | Take a screenshot of a page |
| Browser | **Get Page** | Get the text, HTML or title of a page |
| Browser | **Save as PDF** | Save a page as PDF |
| Browser | **Extract Data** | Extract a table or list from a page |
| Browser | **Fill and Submit Form** | Fill in and submit a form |
| Browser | **Download File** | Download a file from a page |
| Browser and desktop | **Run Steps** | Run a list of browser or desktop steps, with AI repair when a page or app changed |
| Browser and desktop | **Import Steps** | Import steps from a recording, code or a UiPath bot, for approval |
| Approvals | **Sign Steps** | Sign a repaired step list once a person approved it, or record a rejection |
| Administration | **List Machines** | List the Windows machines of RPA Control |
| Work queues | **Add Queue Items** | Add items to a work queue |
| Work queues | **Get Next Queue Item** | Claim the next items of a work queue |
| Work queues | **Complete Queue Item** | Complete a claimed queue item: Done, Business Failure or System Failure |
| Work queues | **Extend Queue Item Lock** | Extend the lock of a claimed queue item |
| Work queues | **Defer Queue Item** | Give a claimed queue item back until a later time |
| Work queues | **List Review Items** | List the work queue items waiting for a person |

The **RPA Queue Trigger** starts the workflow once for each item of a work queue, with a **Lock Time (Seconds)** of 900
by default. How many run at the same time is the queue's limit on runs at once, shared by every queue and workflow that
feeds the same browser service or pool. **Items at Once** (1 to 100, 100 in the work queue patterns) is one workflow's
share of it. Every item a workflow claims must reach Complete Queue Item, on success and on failure. An item that is
never completed goes to review when its lock runs out. The work queue operations, List Review Items and the trigger use
the RPA Queue credential, and List Machines the RPA Control credential, all without a browser. A workflow saved on 0.3.0 keeps RPA Control on its queue nodes.

## Through RPA Control

Run Steps reaches a Windows machine **Direct** by default. To run through RPA Control, set on the Run Steps node:

- **Desktop Connection**: **Through RPA Control**, and pick the RPA Control credential.
- **Machine or Pool**: **A Pool** (any free machine of the pool) or **One Machine**.
- **Pool Name** or **Machine Name**: typed in, never an expression.
- **Wait for a Free Machine (Seconds)**: 300 by default, at most 3,600. A run lasts at most 10 minutes, the wait
  included.

The workflow the import form gives you runs its desktop steps Direct, unless you ran the setup command with
`--control`: then its desktop Run Steps nodes are already set to Through RPA Control and A Pool, with the pool from
`--control-pool` (or Pool Name left for you to fill in).

## Links

[Operations](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/operations.md),
[Steps](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/steps.md),
[Errors](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/errors.md),
[Templates](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/templates.md) (the workflows in the
package's `templates/` folder),
[Architecture](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/architecture.md),
[Your first browser bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/guides/browser-bot.md),
[Your first Windows desktop bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/guides/desktop-bot.md),
[Move a bot](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/guides/move-a-bot.md),
[Many items and long work](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/guides/long-work.md).

Coding agents: the package ships `AGENTS.md` and the builder skill `skills/rpa-bot-builder/SKILL.md`.
`npx n8n-nodes-rpa@0.3.0 guide` prints the guide, and `npx n8n-nodes-rpa@0.3.0 help` lists the offline commands.

Security: [Security](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/docs/reference/security.md). Limitations:
[README](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/README.md#limitations). Support is best effort, through
[GitHub issues](https://github.com/jb-n8n/n8n-nodes-rpa/issues). Report vulnerabilities as
[SECURITY.md](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/SECURITY.md) describes. Changes:
[CHANGELOG](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/CHANGELOG.md), and
[Upgrading from 0.2.0](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/CHANGELOG.md#upgrading-from-020). License:
[MIT](https://github.com/jb-n8n/n8n-nodes-rpa/blob/v0.3.0/LICENSE).
