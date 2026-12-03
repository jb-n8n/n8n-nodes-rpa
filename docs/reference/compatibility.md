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
| 0.2.0 | `ghcr.io/jb-n8n/rpa-browser:0.2.0` (tag `browser-v0.2.0`) | 1.63.0 |
| 0.1.0 | `ghcr.io/jb-n8n/rpa-browser:0.1.0` (tag `browser-v0.1.0`) | 1.63.0 |

A hosted browser or a server you run yourself works when it runs a Playwright 1.63 server.

## The Windows package

The node and the desktop runner talk over the runner's protocol. The node checks the version the runner reports when it
connects, and refuses a runner with another one (`runner_unavailable`, "the desktop runner speaks protocol …").

| Node | Windows package | Runner protocol | Windows |
| --- | --- | --- | --- |
| 0.2.0 | `desktop-v0.2.0` | 1 | Windows Server 2019 or later; tested on Windows Server 2022 and 2025 |
| 0.1.0 | none (no desktop bots) | | |

## Node.js

n8n brings its own Node.js. The setup command run from another computer (`npx n8n-nodes-rpa setup --url …`) needs
Node.js 22.12 or later.
