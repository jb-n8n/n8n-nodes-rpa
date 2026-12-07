# Compatibility

**For:** whoever runs n8n, RPA Control or the Windows machines. **What:** which n8n, browser, Windows package,
PostgreSQL and Windows versions work with each version of the node, and how that is tested.

## n8n

**n8n 2.45 or later, in the 2.x line**, self-hosted. n8n Cloud runs only verified community nodes, and this one
cannot be verified. n8n 3 is not supported yet.

| n8n | Status | How it is tested |
| --- | --- | --- |
| 2.45.3 | Oldest supported | Every pull request that changes what the check builds or runs, and nightly on `main` |
| Current stable (2.49.9 on 2026-12-02) | Supported | The same; must pass |
| Current beta (2.50.5 on 2026-12-02) | Tested, not supported yet | The same; allowed to fail, and the run says so |
| Before 2.45 | Not supported | Not tested. 0.1.0 was tried on 2.41; 0.2.0 was not |
| 3.x | Not supported yet | Not tested |

The stable and beta versions are n8n's npm dist-tags `stable` and `beta`, read when the job starts, so a new n8n
release is tested the night it is published. The job is `.github/workflows/n8n-compat.yml`. For each version it runs
`docker/test/n8n-compat.sh <version>`, which you can also run on your computer:

1. It builds `docker/n8n.Dockerfile` on `n8nio/n8n:<version>`, with the package packed from the checkout and installed
   in n8n's nodes folder, where **Settings → Community nodes** installs it.
2. It starts the compose stack (`docker-compose.yml`) on that image, with the browser service, the sample site and RPA Queue, and
   checks that n8n itself loaded the RPA node and every credential it lists.
3. It runs the setup command inside n8n's container, with no API key.
4. It imports every other workflow the package ships and runs the Hello world example: a screenshot of example.com
   and the sample site's table through the browser service.
5. It runs the daily retention pass of **RPA: Operations** on rows it made and checks what it deletes.
6. It checks that a bot in another project reads only the approvals **RPA: Approved steps** lets it read, before and
   after `check layout --fix`.
7. It checks the import form's step editor on two copies of the form, then runs `setup --control` against a stand-in
   for RPA Control.
8. It makes a queue in the stack's RPA Queue with `queue-key`, connects n8n with `setup --queue`, and runs two workflows
   with the node: one adds an item, the other claims and completes it. It checks that the client key is in no log, and
   that the browser and the sample site cannot reach RPA Queue.

Why 2.45: 0.2.0 was built and tried on n8n 2.45.3. The setup command uses n8n 2.45's command line, and the agent
toolkit follows the tools of n8n 2.45's MCP server (AGENTS.md). The node's peer dependency says the same:
`"n8n-workflow": ">=2.45.0 <3.0.0"`. It is optional, so npm never installs it: n8n provides its own copy.

When you upgrade n8n, check this page first. A new n8n minor version is supported once it is n8n's stable release
and the job passes on it.

## The browser service

The node's `playwright-core` and the browser service's Playwright must be the same version
([n8n operator reference](operator.md#where-the-browser-runs), Version matching). A mismatch fails every run with
`browser_unavailable`.

| Node | `rpa-browser` image | Playwright |
| --- | --- | --- |
| 0.4.0 | `ghcr.io/jb-n8n/rpa-browser:0.4.0` (tag `browser-v0.4.0`) | 1.63.0 |
| 0.3.0 | `ghcr.io/jb-n8n/rpa-browser:0.3.0` (tag `browser-v0.3.0`) | 1.63.0 |
| 0.2.0 | `ghcr.io/jb-n8n/rpa-browser:0.2.0` (tag `browser-v0.2.0`) | 1.63.0 |
| 0.1.0 | `ghcr.io/jb-n8n/rpa-browser:0.1.0` (tag `browser-v0.1.0`) | 1.63.0 |

A hosted browser or a server you run yourself works when it runs a Playwright 1.63 server.

## The Windows package

A node runs bots on the Windows package of its own release or a later one. Upgrade the Windows package with the node:
a node refuses a runner older than the package it shipped with.

When the node connects, the desktop runner reports its protocol and its version. Before any step runs, the node refuses
with `runner_unavailable`, and the RPA Desktop Runner credential's test fails with the same message:
- a runner with another protocol: "the desktop runner speaks protocol …". When the runner's protocol is newer, the
  message says to upgrade the node in n8n; otherwise it says to upgrade the Windows package on that machine.
- a runner older than the node's Windows package, or one that reports no version: "the desktop runner on that machine
  reports version …; this node needs the Windows package 0.4.0 or later: upgrade the Windows package on that machine …".

The 0.4.0 node needs the Windows package 0.4.0. It refuses every runner of 0.3.0 and older.

| Node | Windows package | Runner protocol | Windows |
| --- | --- | --- | --- |
| 0.4.0 | `desktop-v0.4.0` | 1 | Windows Server 2019 or later; Windows 10 1809 or later and Windows 11 on the direct connection only |
| 0.3.0 | `desktop-v0.3.0` | 1 | Windows Server 2019 or later; Windows 10 1809 or later and Windows 11 on the direct connection only |
| 0.2.0 | `desktop-v0.2.0` | 1 | Windows Server 2019 or later, Windows 10 1809 or later and Windows 11; tested on Windows Server 2022 and 2025 |
| 0.1.0 | none (no desktop bots) | | |

**Upgrade order.** Upgrade the node in n8n first, and the browser image with it, as their Playwright versions must
match ([The browser service](#the-browser-service)). Then upgrade the Windows machines. Until a machine has the new
package, the node refuses it and runs nothing there. A Windows package newer than the node is not tested.

A runner needs a token of at least 32 characters. The installer writes 48, so this matters only for a token you wrote
yourself.

A test pins the oldest runner version the node accepts to the version of the Windows package
(`packages/engine/test/desktop-runner-version.test.ts`), and checks the refusals above.

## RPA Control

RPA Control is new in 0.3.0: the 0.3 node and Windows package connect to it, and no older version does.

| Node | RPA Control image | RPA Queue image |
| --- | --- | --- |
| 0.4.0 | `ghcr.io/jb-n8n/rpa-control:0.4.0` | `ghcr.io/jb-n8n/rpa-queue:0.4.0` |
| 0.3.0 | `ghcr.io/jb-n8n/rpa-control:0.3.0`, which also held the work queues | none |

A release publishes its three images, `rpa-browser`, `rpa-queue` and `rpa-control`, under one version from the tag
`browser-v<version>`. Run RPA Control and RPA Queue of the node's release. The node does not check their version, and
only the images of one release are tested together. RPA Queue is new in 0.4.0. In 0.3.0 the work queues were part of
RPA Control, and RPA Control 0.4.0 serves none.

A database of an earlier release is not upgraded: RPA Control and RPA Queue refuse it at start and in the migration
step, and start on an empty database.

| What | Tested in CI | Not tested |
| --- | --- | --- |
| PostgreSQL | 16, 17 and 18: the job `control-db` of `.github/workflows/ci.yml` runs RPA Control's database tests on each, directly and through PgBouncer in transaction mode. 16 and 17 are required checks; 18 is not yet | 13 to 15. The schema needs PostgreSQL 13 or later and no extension (`images/control/migrations/0001_init.sql`) |
| Windows machines that dial out to RPA Control | The job `msi` of `.github/workflows/desktop.yml` installs the MSI through RPA Control, upgrades it and removes it, on GitHub's `windows-latest` runner image, whose Windows Server release GitHub chooses | Every Windows Server release that image is not. Windows 10 and 11 cannot dial out (below) |
| Replicas | One, or two on one database of which one leads ([Two replicas](../../images/control/README.md#two-replicas)): the leader tests run in the job `control-db` | More than two is refused: the chart's `control.replicas` and the ECS module's `desired_count` take 1 or 2 |

**Windows Server only.** A machine that dials out to RPA Control runs unattended (`-Unattended`): the RPA Supervisor
holds the connection and signs the bot user in for each run. The installer sets that up on Windows Server 2019 or later
only, and refuses it on Windows 10 and 11, so those connect only the direct way ([Windows guide](../install/windows.md)).
Such a machine has no browser: the installer refuses `-WithBrowser` with `-ControlUrl`. Unattended needs RPA Control:
the installer refuses `-Unattended` without `-ControlUrl`, and a direct install, on any of these Windows versions, is
for a signed-in bot user.

**Key exchange.** RPA Control offers the hybrid post-quantum group `X25519MLKEM768` first on its TLS connections, and a
connection uses it only where the other end has it too: n8n on Node.js 22.20 or later (24.5 or later on Node.js 24),
Windows only on the builds that have the groups and with them turned on, PostgreSQL 18 or later built with OpenSSL 3.5
or later. The table in [Key exchange, connection by connection](security.md#key-exchange-connection-by-connection) says
which connection uses what, and how to check it.

## Node.js

n8n brings its own Node.js. The setup command run from another computer (`npx n8n-nodes-rpa setup --url …`) needs
Node.js 22.12 or later.
