# Compatibility

Which n8n, browser and Windows package versions work with each version of the node, and how that is tested.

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
2. It starts the compose stack (`docker-compose.yml`) on that image, with the browser service and the sample site, and
   checks that n8n itself loaded the RPA node and every credential it lists.
3. It runs the setup command inside n8n's container, with no API key.
4. It imports every other workflow the package ships and runs the Hello world example: a screenshot of example.com
   and the sample site's table through the browser service.

Why 2.45: 0.2.0 was built and tried on n8n 2.45.3. The setup command uses n8n 2.45's command line, and the agent
toolkit follows the tools of n8n 2.45's MCP server (AGENTS.md). The node's peer dependency says the same:
`"n8n-workflow": ">=2.45.0 <3.0.0"`. It is optional, so npm never installs it: n8n provides its own copy.

When you upgrade n8n, check this page first. A new n8n minor version is supported once it is n8n's stable release
and the job passes on it.

## The browser service

The node's `playwright-core` and the browser service's Playwright must be the same version
([Operator guide](operator.md#where-the-browser-runs), Version matching). A mismatch fails every run with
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
| 0.3.0 | `desktop-v0.3.0` | 1 | Windows Server 2019 or later |
| 0.3.0 | `desktop-v0.2.0`, the minor version before | 1 | Windows Server 2019 or later |
| 0.2.0 | `desktop-v0.2.0` | 1 | Windows Server 2019 or later; tested on Windows Server 2022 and 2025 |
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

## Node.js

n8n brings its own Node.js. The setup command run from another computer (`npx n8n-nodes-rpa setup --url …`) needs
Node.js 22.12 or later.
