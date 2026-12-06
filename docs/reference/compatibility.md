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
| 0.3.0 | `ghcr.io/jb-n8n/rpa-browser:0.3.0` (tag `browser-v0.3.0`) | 1.63.0 |
| 0.2.0 | `ghcr.io/jb-n8n/rpa-browser:0.2.0` (tag `browser-v0.2.0`) | 1.63.0 |
| 0.1.0 | `ghcr.io/jb-n8n/rpa-browser:0.1.0` (tag `browser-v0.1.0`) | 1.63.0 |

A hosted browser or a server you run yourself works when it runs a Playwright 1.63 server.

## The Windows package

A node runs bots on the Windows package of its own minor version and of the minor version before it. A 0.3 node runs on
0.3 and 0.2 machines.

When the node connects, the desktop runner reports its protocol and its version. Before any step runs, the node refuses
with `runner_unavailable`, and the RPA Desktop Runner credential's test fails with the same message:
- a runner with another protocol: "the desktop runner speaks protocol …". When the runner's protocol is newer, the
  message says to upgrade the node in n8n; otherwise it says to upgrade the Windows package on that machine.
- a runner older than 0.2.0, or one that reports no version: "the desktop runner on that machine reports version …;
  this node needs the Windows package 0.2.0 or later: upgrade the Windows package on that machine …".

| Node | Windows package | Runner protocol | Windows |
| --- | --- | --- | --- |
| 0.3.0 | `desktop-v0.3.0` | 1 | Windows Server 2019 or later; Windows 10 1809 or later and Windows 11 on the direct connection only |
| 0.3.0 | `desktop-v0.2.0`, the minor version before | 1 | Windows Server 2019 or later; Windows 10 1809 or later and Windows 11 on the direct connection only |
| 0.2.0 | `desktop-v0.2.0` | 1 | Windows Server 2019 or later, Windows 10 1809 or later and Windows 11; tested on Windows Server 2022 and 2025 |
| 0.1.0 | none (no desktop bots) | | |

**Upgrade order.** Upgrade the node in n8n first, and the browser image with it, as their Playwright versions must
match ([The browser service](#the-browser-service)); then the Windows machines, one by one when it suits you. A machine
you have not upgraded yet keeps running its bots. A Windows package newer than the node is not tested. From 0.2 to 0.3
that order works too, because the runner's protocol did not change and what is new on the runner serves only new steps
(`readTable` and row targets), but do not count on it for later versions.

What a 0.2 machine does not do under a 0.3 node:
- It cannot run a step set with a `readTable` step or a row target (a grid row named by a column's value). Such a step
  set fails `runner_unavailable` before the run starts, so no step of it runs, with "these steps hold a readTable step,
  which needs the Windows package 0.3.0 or later on the runner's machine: upgrade the Windows package on that machine
  to this node's version" (for a row target, "these steps hold a row target …"). A 0.2 runner would ignore a row
  condition, so the node never sends one there.
- It does not connect through RPA Control. n8n reaches it directly, with the RPA Desktop Runner credential. Machines
  that connect through RPA Control are new in 0.3, so none of them runs an older version.
- Its runner knows the English write and destructive words only. AI repair does not depend on that: before it opens,
  selects or clicks a control, the 0.3 node itself checks the control's name and automation id against the words of
  every language it knows (English, German, French, Spanish and Japanese).
- It does not check that only administrators can change the folders of the helper programs its policy lists
  (`helperProcesses`).

A 0.3 runner needs a token of at least 32 characters. The installer writes 48, so this matters only for a token you
wrote yourself.

A test runs the node on a fake runner that has only the 0.2.0 runner's methods and parameters
(`packages/engine/test/desktop-previous-minor.test.ts`): a plain bot, AI repair with its proof, the refusal of a
`readTable` step and of a row target before the run, and the refusals above. The same test fails when the runner gains a method it does not list, so that a fallback for older
machines and a row here come with it.

## RPA Control

RPA Control is new in 0.3.0: the 0.3 node and Windows package connect to it, and no older version does.

| What | Tested in CI | Not tested |
| --- | --- | --- |
| PostgreSQL | 16, 17 and 18: the job `control-db` of `.github/workflows/ci.yml` runs RPA Control's database tests on each, directly and through PgBouncer in transaction mode. 16 and 17 are required checks; 18 is not yet | 13 to 15. The schema needs PostgreSQL 13 or later and no extension (`images/control/migrations/0001_init.sql`) |
| Windows machines that dial out to RPA Control | The job `msi` of `.github/workflows/desktop.yml` installs the MSI through RPA Control, upgrades it and removes it, on GitHub's `windows-latest` runner image, whose Windows Server release GitHub chooses | Every Windows Server release that image is not. Windows 10 and 11 cannot dial out (below) |
| Replicas | One, or two on one database of which one leads ([Two replicas](../../images/control/README.md#two-replicas)): the leader tests run in the job `control-db` | More than two is refused: the chart's `control.replicas` and the ECS module's `desired_count` take 1 or 2 |

**Windows Server only.** A machine that dials out to RPA Control runs unattended (`-Unattended`): the RPA Supervisor
holds the connection and signs the bot user in for each run. The installer sets that up on Windows Server 2019 or later
only, and refuses it on Windows 10 and 11, so those connect only the direct way ([Windows guide](../install/windows.md)).
Such a machine has no browser: the installer refuses `-WithBrowser` with `-ControlUrl`.

**Key exchange.** RPA Control offers the hybrid post-quantum group `X25519MLKEM768` first on its TLS connections, and a
connection uses it only where the other end has it too: n8n on Node.js 22.20 or later (24.5 or later on Node.js 24),
Windows only on the builds that have the groups and with them turned on, PostgreSQL 18 or later built with OpenSSL 3.5
or later. The table in [Key exchange, connection by connection](security.md#key-exchange-connection-by-connection) says
which connection uses what, and how to check it.

## Upgrade from 0.3.0

This release moves the work queues to RPA Queue, a service of its own. Upgrade in this order:

1. Back up RPA Control's database. RPA Control 0.3.0 starts on a migrated database only with the newer-schema switch,
   which the chart and the ECS module have and the compose stack does not.
2. RPA Control and the browser service. RPA Control migrates its database when it starts. The browser image keeps
   Playwright 1.63.0, so the 0.3.0 node still works with it.
3. RPA Queue, which is new: [compose](../install/rpa-queue.md), [Kubernetes](../install/rpa-queue-kubernetes.md),
   [Amazon ECS](../install/rpa-queue-ecs.md).
4. The n8n package, on every main instance, worker and webhook processor.
5. The setup command, once, with the options you set it up with ([Upgrade the node](operator.md#upgrade-the-node)).
6. The instance policy: the RPA Queue address on `services.queue`
   ([Upgrade from 0.3.0](instance-policy.md#upgrade-from-030)). Not before step 4.
7. `setup --queue`, then `setup --alerts <address>`, and the move of the work queues
   ([Moving work queues to RPA Queue](../install/rpa-control.md#moving-work-queues-to-rpa-queue)).
8. The Windows machines, one by one, when it suits you.

What works in between. No CI job runs these pairs: `docker/test/n8n-compat.sh` tests the current version only.

| Pair | What works | Tested together |
| --- | --- | --- |
| The 0.3.0 node and the new RPA Control | Everything the 0.3.0 node does: runs through RPA Control, List Machines, and the work queues RPA Control made on 0.3.0. The protocol is still `rpa-control/1`, and this release only adds to it: an optional field of a defer, a count in an item's answer, and a path for read-only keys | No |
| The new node and RPA Control 0.3.0 | Everything but **Send to Review After (Deferrals)** on a Defer Queue Item node: RPA Control 0.3.0 ignores the field and defers the item, and the node then fails that item with a message that says RPA Control is older than the node | No |
| 0.3.0 Windows machines and the new RPA Control | Runs, as before: the machine's side of the protocol did not change | No |
| The 0.3.0 node and RPA Queue | Nothing: the 0.3.0 package has no RPA Queue credential | No |

Read-only keys, and RPA Queue following a pool's machines with one, need the new RPA Control. Going back:
[Go back to 0.3.0](../install/rpa-queue.md#go-back-to-030).

## Node.js

n8n brings its own Node.js. The setup command run from another computer (`npx n8n-nodes-rpa setup --url …`) needs
Node.js 22.12 or later.
