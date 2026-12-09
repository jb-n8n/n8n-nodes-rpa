# Security policy

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on [the repository](https://github.com/jb-n8n/n8n-nodes-rpa/security/advisories/new). Do not open an issue, pull request or discussion for a vulnerability: they are public.

Include what you ran (operation, credential mode, options), what happened, what you expected, and a minimal reproduction. Leave real secrets out of the report: describe them, or use the synthetic values from the sandbox.

Please keep the report private until a fixed version is published or we agree on a date. You will get a first answer within a week.

## Fix times and advisories

Each confirmed report gets a severity from its CVSS score, which GitHub's advisory form computes. These are the target times from confirmation to a published fixed version. They are targets, not commitments: this is a personal project with one maintainer, and a fix that needs a change in n8n, Playwright or Windows waits for theirs.

| Severity | Target |
|---|---|
| Critical | 7 days |
| High | 30 days |
| Moderate | 90 days |
| Low | The next release |

Every confirmed vulnerability is published as a GitHub Security Advisory of this repository (**Security → Advisories**), with a CVE identifier requested through GitHub, once the fixed version is out. The advisory names the affected and the fixed versions of each part it touches (the npm package, the `rpa-browser` image, the Windows package) and credits the reporter unless they ask not to be named. The `CHANGELOG.md` section of the fixed version links it. Until then the report stays a private draft advisory, where you can follow and discuss the fix.

## Supported versions

Only the latest published version of `n8n-nodes-rpa` (on npm, and the same tarball on the GitHub Release), the `ghcr.io/jb-n8n/rpa-browser`, `ghcr.io/jb-n8n/rpa-queue` and `ghcr.io/jb-n8n/rpa-control` images of the most recent `browser-v<version>` tag (no `latest` tag is published), and the Windows package of the latest `desktop-v<version>` GitHub Release (`rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip`, `rpa-windows-x64.msi` and `Get-Rpa.ps1`) are supported. Fixes land on `main` and ship in a new version.

## Scope

In scope:
- The npm package `n8n-nodes-rpa` (`packages/n8n-nodes-rpa`, with the engine `packages/engine` built into it): the node, the credentials, the templates, and the `n8n-nodes-rpa` command (the package's bin, `packages/n8n-nodes-rpa/setup`): `setup`, `control` (RPA Control's admin API), `machines migrate`, `keys` (the approval keys and the instance policy's trusted keys), `check layout` (whose `--fix` changes workflows), and the offline commands `steps check`, `explain`, `guide`, `workflow new`, `workflow copy-entry` and `site-login sheet`.
- The `rpa-browser` image (`images/browser`): the token gate in front of the browser server, its supervisor and its Dockerfile.
- The `rpa-queue` and `rpa-control` images (`images/control`, one code base): the service and admin listeners of RPA Queue and RPA Control, their admin API and `control` command line, the console and its single sign-on, the audit delivery, their database migrations and their Dockerfile.
- The compose stack and images: `docker-compose.yml`, `docker-compose.dev.yml`, `docker-compose.queue.yml`, `docker/`.
- The deployment files in `deploy/`: the Helm chart and the Terraform modules.
- The Windows package (`desktop/`, and the browser host `images/browser/host`), as released in `rpa-windows-x64.zip`, `rpa-browser-windows-x64.zip` and `rpa-windows-x64.msi`: the MSI and its install actions, the download script `Get-Rpa.ps1`, the installer and uninstaller scripts, the `rpa` command, the desktop runner `RpaRunner.exe`, the RPA Supervisor service `RpaSupervisor.exe` (with its enrollment and connection to RPA Control), the policy tool `RpaPolicy.exe`, the RPA Recorder `RpaRecorder.exe`, and the browser host.

Out of scope:
- The sandbox site (`sandbox/portal`). It is a deliberately weak mock site with attack pages for tests; its synthetic passwords, TOTP secrets and missing protections are intended.
- Vulnerabilities in n8n, Playwright, Chromium or Mailpit themselves. Report those to their maintainers; tell us if this project makes one easier to exploit.
- Anything that needs control of the n8n instance, its database or the workflow editor beyond what the safety model below says a workflow editor can do.

## What the safety model is designed to do

The full rules are in the [security reference](docs/reference/security.md#browser-runs). Desktop runs follow the desktop runner's local policy on the Windows machine ([Desktop runs](docs/reference/security.md#desktop-runs)), not the browser rules in the bullets below. A Windows machine set up with the installer trusts the n8n that holds its runner token: the runner's policy keeps runs, mistakes and AI repair within the allowed apps. With the browser installed beside the runner (`-WithBrowser`, which the installer leaves out by default), whoever holds the browser token acts as the bot user beyond that policy, so the policy is then no barrier against that n8n (see the install guide, [Who can reach the ports](docs/install/windows.md#who-can-reach-the-ports)). In short, a report is a vulnerability when one of these does not hold:

- A run opens only the sites its operation allows: the URL's site plus **Also Allow These Sites**, or, with a Site Login, only the sites listed in that credential.
- Sites on your own network (loopback, private, link-local, shared address space) are blocked as literal addresses, as names that resolve to them and on every redirect hop, unless **Allow Private Network** is on. In Browser Server and CDP modes the browser looks names up itself: a name whose answer changes can still lead a navigation to such an address ([Names a remote browser looks up](docs/reference/security.md#names-a-remote-browser-looks-up)); that limit is known and not a vulnerability.
- Read operations send nothing: only GET, HEAD and OPTIONS leave the browser. Writes happen only where the operation allows them: the submit click of Fill and Submit Form, the `submit` and `download.via` targets that steps declare (signed, or allowed for unsigned steps), or a request the approver allowed on a signed step (`allow`), each only while its own step runs and at most 3 times. With a Site Login, two more kinds of write pass at any moment of the run, with no count limit: a POST to a page under **Pages Where the Password May Be Typed** (the **Login Page URL**'s page when that field is empty), and, except in AI repair, its proof and Import Steps, any request that a sub-frame on a site under **Sites Allowed in Embedded Frames** sends to a site under that field. AI repair and its proof send no other writes and stop on a page address that names a destructive action.
- Site Login secrets reach a page only through a `signIn` step on a listed login page, and every text output, error and trace passes through a masker that holds every secret of the run. Run Steps runs a `signIn` step from a step list only when the list is signed, or when it is unsigned with **Require Signed Steps** off and **Allow Unsigned Writes** on; on a first run or a repair, the agent signs in with its own tool, and the proof replays the compiled steps before they are signed (their sign-in too, when the sign-in was built or repaired). With **Allow Unsigned Writes** on, whoever can set the steps drives the Site Login and, on a login page that copies typed values into the page, can read its password out through step outcomes.
- With **Require Signed Steps** on, only steps whose key-pair signature verifies with the **RPA Step Verification** credential run, and a signature is bound to its Site Login and its n8n instance. A signature that is not a key-pair one is refused before anything runs.
- The fifteen literal-only settings (**Require Signed Steps**, **Allow Private Network**, **Allow Unsigned Writes**, **Deliver Unconfirmed Rows**, the **Login Breaker Reset Key** of Run Steps and Import Steps, **AI Repair Reset Key**, **Show the Model Screenshots** and **One Session for All Items**, **One-Time Code Workflow**, Import Steps' **Try Only**, **Sign-Ins Per Hour**, **Approved Steps Workflow** and **Pool Name for the Workflow File**, and Sign Steps' **Approver Allowlist** and **Approval Form Page**) cannot be switched by item data.
- Sign Steps signs only in the import form's and **RPA: Approve by email**' executions, and never in a workflow with **Available in MCP** on. These are tripwires (see the accepted risks), so a way around them through a workflow hidden from the MCP is not a vulnerability.
- Pages cannot open channels the engine does not see: shared workers, WebSockets from workers, WebSocketStream, WebTransport and WebRTC are unavailable in every frame.
- The browser gate forwards only connections that carry the token and refuses launch options other than `headless`, `timeout` and `slowMo`, and any browser but Chromium.
- On the Windows machine, the runner starts only the apps its policy allows, and uses a write control or gated key the policy lists only for a step marked as a write; Run Steps sends one only when the steps are signed, or unsigned with **Require Signed Steps** off and **Allow Unsigned Writes** on. Before approval, desktop AI repair acts only in the runner's repair and probe modes, and a repair screenshot shows only the run's own windows, with the masked values the [desktop rules](docs/reference/security.md#desktop-runs) list covered.

The [security reference](docs/reference/security.md#accepted-risks) lists the accepted risks (an agent connected as the owner can sign, side effects of GET requests, Data Table write access, secrets drawn in images or canvas, and others). Reports that only restate an accepted risk are welcome as hardening suggestions, but are not treated as vulnerabilities.
