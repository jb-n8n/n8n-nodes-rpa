# Contributing

Thanks for helping. Bug reports, fixes and documentation improvements are welcome; for a larger change, open an issue
first so we can agree on the approach.

## Build and test

You need Node.js 22.12 or later (22.20 or later for RPA Control), pnpm 10.32.1 (`corepack enable` picks up the pinned
version on Node 22 and 24; Node 25 and later ship without corepack, so use `npm install -g pnpm@10.32.1`), Docker with
Compose for the stack, and a local Chromium for the engine tests (`npx playwright@1.63.0 install chromium`). Building
the templates and the workflow patterns (`pnpm --filter n8n-nodes-rpa templates`) needs Node.js 22.18 or later: it reads
the node's TypeScript directly. The node's tests run on Node.js 22.12 or later; only the tests of n8n's vm expression
engine need Node.js 24 or later (its `isolated-vm` has no build for Node 22) and are skipped below it.

```bash
pnpm install
pnpm -r build
pnpm test            # engine, node, eval, sandbox, gate, RPA Control, deploy script (one suite at a time)
pnpm -r typecheck
pnpm -r lint
pnpm acceptance      # offline; ANTHROPIC_API_KEY adds the live-model parts
make -C deploy check # the Helm chart, the Terraform modules and the alert rules (needs terraform, helm, kubeconform, promtool; tflint optional)
```

The Redis tests of the queue-mode breaker and lock run when `REDIS_URL` points at a test database (for example
`REDIS_URL=redis://localhost:6379/15`); without it they are skipped.

Run one test file with `pnpm --filter n8n-rpa-engine exec vitest run <file>` or
`pnpm --filter n8n-nodes-rpa exec vitest run test/<file>`.

| Suite | Command | Covers |
|---|---|---|
| Engine | `pnpm --filter n8n-rpa-engine test` | Step runner, locators, policy and address checks, masking, signing, traces, the agent loop (with a scripted fake model), compile, prove, imports. Runs against the sandbox and a real Chromium. |
| Node | `pnpm --filter n8n-nodes-rpa test` | Every operation through an n8n execution harness, the credentials, the templates' JSON, and the doc texts the docs quote (`test/readme.test.ts`). |
| Eval | `pnpm --filter n8n-rpa-eval test` | The eval's fixtures and leak detectors. `pnpm --filter n8n-rpa-eval start` runs the live heal-rate eval (needs `ANTHROPIC_API_KEY`). |
| Sandbox and gate | `pnpm --filter n8n-rpa-sandbox test`, `pnpm --filter n8n-rpa-gate test` | The sample site and the browser's token gate. |
| RPA Queue and RPA Control | `pnpm --filter n8n-rpa-control test` | The code of both images: the protocol, the console, the machine side and the work queues. The database tests run when `RPA_CONTROL_TEST_DATABASE_URL` names a PostgreSQL (and `RPA_CONTROL_TEST_APP_DATABASE_URL` the runtime role); without it they are skipped. |
| Deploy script | `node --test "deploy/scripts/test/*.test.mjs"` | `deploy/scripts/desktop-testbed.sh` against fake terraform, aws and curl (one test needs `pwsh`), and the alert rules and the dashboard in `deploy/monitoring` against the metrics the services expose. |
| Acceptance | `pnpm acceptance` | The acceptance criteria through the templates. |
| Desktop | see [`desktop/README.md`](desktop/README.md#building-and-testing) | The runner, the recorder and the installer (.NET and Pester). |

**Stacks.** `docker compose up --build -d` runs n8n with the node built from the source, the browser, the sandbox,
Mailpit and RPA Queue ([browser bot guide](docs/guides/browser-bot.md)). `./quickstart.sh` does the first run: `.env`, the stack, n8n's
owner account and the setup command. `docker compose -p n8n-rpa-queue -f docker-compose.yml -f docker-compose.dev.yml -f docker-compose.queue.yml up -d --build`
runs n8n in queue mode with Postgres, Redis and two workers, on its own ports (n8n http://localhost:35678). It needs
`N8N_ENCRYPTION_KEY` in `.env`, the same key for n8n and its workers.
With `docker-compose.dev.yml` in the command, `SANDBOX_SAP=realistic` switches the sandbox's SAP pages to a realistic
look-alike ([runbook](docs/onboarding/sap-lookalike.md)). `docker/n8n.Dockerfile` builds the n8n image with the node
baked in.
Rebuild after changing the engine or the node: `docker compose up --build -d n8n`.

**Secrets in this repo.** `.env` is git-ignored: copy `.env.example`. n8n writes its encryption key into the `n8n_data`
volume, so treat that volume as secret. Every password, TOTP secret and key in the sandbox, the templates and the tests
is synthetic.

**Layout.** `packages/engine` (the engine, bundled into the node), `packages/n8n-nodes-rpa` (the node, its credentials
and templates), `packages/eval` (the heal-rate eval and acceptance tests), `sandbox/portal` (the sample site),
`images/browser` (the `rpa-browser` image: run-server, token gate, supervisor), `images/control` (RPA Queue and RPA Control),
`docker/` (the n8n image), `deploy/` (Helm chart, Terraform), `desktop/` (the Windows runner,
recorder, policy tool and installer), `AGENTS.md` and `skills/` (the guide and skill for coding agents) and `docs/`
(guides, reference, install and deploy runbooks).

## Changes

- **Test first.** A fix comes with a test that fails without it. A change to the safety model (allowlist, writes,
  masking, signing, AI repair) needs a test for the boundary it moves.
- **Messages are part of the interface.** Every user-facing message lives in `packages/engine/src/messages.ts` or next to
  the node's operations, and tests assert them word for word. Update the tests with the text.
- **Stored identifiers do not change.** Credential type IDs (`playwright*Api`), the node type name (`playwright`), the
  Data Table names (`playwright_steps`, `playwright_runs`), the signing domain and the breaker key are stored in users'
  workflows and data; renaming them breaks existing installs.
- **User-facing wording** calls the product, the node and the credentials RPA (or browser for the browser itself).
  "Playwright" appears where it means Playwright itself: the browser server protocol, the version match, the install
  command for a local browser, the Playwright recorder and Playwright code for Import Steps.
- Keep commits focused, and describe what changed and why.
- Maintainers keep their private working notes outside the repository (the paths `.gitignore` lists under "Maintainers' private notes"); never commit them.

## The secret scans

CI scans for secrets with gitleaks, the default rules plus `.gitleaks.toml`; the commands are in
`.github/scripts/gitleaks-scan.sh`. A pull request's run uses that pull request's own copy of the script and the
configuration, so a change to either is reviewed like code.

- **`gitleaks`** (a job of `ci.yml`, a required check) scans what the run is about. On a pull request: the pull
  request's own commits, every one of them, so a value added in an early commit and removed in a later one is still
  reported. On a push to `main`, or a run started by hand on `main`: the whole history of `main`. On a run started by
  hand on another ref: the commits between its merge base with `main` and the ref. A merge commit is read against its
  first parent, so what a merge adds (a file that came in with it, a value written in to resolve a conflict) counts. A
  finding on some other branch does not turn this check red.
- **`gitleaks-all-branches`** (its own workflow, `gitleaks-all-branches.yml`) scans every branch and tag, once a day and
  on demand. It is not a check of pull requests and does not block a merge. When it finds something the run fails and
  names the rule, the file, the line, the commit and the refs that hold it; the value itself is never printed.

If a scan reports a finding:

1. If the value was ever real, revoke it first, before anything else. Deleting a branch does not remove its commits
   from GitHub (a closed pull request's own ref keeps them reachable); only revoking makes a real value safe.
2. On your branch, replace the value. A test fixture takes an obviously fake value that no default rule matches (for a
   private key block, do not write a key block at all: build the text at run time). Do not allowlist a path; the
   allowlist in `.gitleaks.toml` holds exact fake values only, and a new entry needs a reason.
3. If the finding is in a commit older than your newest one, a fix on top is not enough, because the old commit stays in
   the history and both scans read it. History is not rewritten in place here: publish the work again from a new branch
   with a clean history (create it from `main`, apply the final changes as fresh commits, open a new pull request) and
   delete the old branch.
4. If the finding is already on `main` (history is not rewritten, so every later scan of `main` reports it): revoke the
   value, then add the finding's fingerprint, `<commit>:<file>:<rule>:<line>` (the error line reads `rule <rule> at <file>:<line> in commit <commit>`), to
   `.gitleaksignore` with a comment above it that gives the date and the reason. That file is for revoked values on
   `main` only; `.gitleaks.toml` stays for exact fake values.

What the scans do not read: commit messages, the refs of closed pull requests (`refs/pull/*`), and values inside
archives or other compressed or encoded files (every file is read as text, so a `-diff` attribute or a NUL byte does
not hide a value, but a compressed file shows no readable value).

## Releases

Releases are published from GitHub Actions, never from a laptop. One version number covers three releases, each from
its own tag on a commit on `main`, and one `CHANGELOG.md` section, `## <version> (<date>)`, is the notes of all three:
the workflows cut out the section whose heading starts `## <version>` and do not read the date.

- **The node**, `.github/workflows/publish.yml`, from a `v<version>` tag, where `<version>` is the one in
  `packages/n8n-nodes-rpa/package.json`. The workflow tests in a job without publish rights. Beside it, a job that
  only installs and builds the package packs the tarball with `packages/n8n-nodes-rpa/scripts/pack.mjs`
  (devDependencies and scripts stripped, the manifest checked) and cuts the notes; the test job packs too, and the two
  tarballs must have the same SHA-256. A job with no checkout publishes the pack job's tarball to npm with provenance,
  under the dist-tag `latest` (`next` for a prerelease such as `v0.3.0-rc.1`); once it has, a last job with no
  checkout attests the same tarball and its SBOM and creates the GitHub Release `v<version>` with the tarball, its
  SHA-256, the SBOM (`n8n-nodes-rpa-<version>.cdx.json`) and the notes.
- **The `rpa-browser`, `rpa-queue` and `rpa-control` images**, `.github/workflows/browser-image.yml`, from a
  `browser-v<version>` tag; all three carry that version. The browser image's Playwright
  version must equal the node's `playwright-core`.
- **The Windows package**, `.github/workflows/desktop-release.yml`, from a `desktop-v<version>` tag, where `<version>`
  is the `<Version>` in `desktop/Directory.Build.props` (`X.Y.Z`, or `X.Y.0-beta.N` for a pre-release, which makes the
  release a prerelease). It builds, tests and attests both zips, the MSI (`rpa-windows-x64.msi`), `Get-Rpa.ps1` and
  their SBOMs, and creates the GitHub Release `desktop-v<version>`. A manual run on `main` is a dry run that publishes
  nothing ([desktop/README.md](desktop/README.md#releasing-the-windows-package)).

Before the first tag, turn on **Enable release immutability** in the repository settings (General, Releases): a
release published after that keeps its files and its tag. Both release workflows create the release as a draft,
upload its files and only then publish it, which immutable releases require.

A maintainer sets the version in both files, writes the `CHANGELOG.md` section, and pushes the tags in this order: the
image, the node, then the Windows package, on the same commit. Each release then points only at what is published
already: the node's guides name the image, and the Windows package needs that node version.

## The community package scan

The package is unverified on purpose: it drives a browser through `playwright-core`, which n8n's verification rules do
not allow. `pnpm -r lint` runs the plugin's `recommendedWithoutN8nCloudSupport` set over the node's TypeScript, with four
rules off (runtime dependencies, `usableAsTool`, the `n8n-workflow` peer range, one credential per node). n8n's scanner (`npx @n8n/scan-community-package n8n-nodes-rpa`)
applies the full `recommended` set to the published package. Run over the packed `dist/` from the code, that set
reports these, which are expected; anything else is a regression. The scanner's own file set may differ: run it once
after each release and update this list.

- `no-runtime-dependencies` (package.json): `playwright-core`, `fflate` and `redis`.
- `node-usable-as-tool` (Playwright.node.ts): left out on purpose; tool conversion would drop the model input and the
  extra outputs.
- `valid-peer-dependencies` (package.json): the `n8n-workflow` peer is the range of n8n versions the node supports
  ([Compatibility](docs/reference/compatibility.md)), not `*`.
- `single-credential-per-node` (Playwright.node.ts): the node takes several credentials at once on purpose, so that the
  key that approves steps is a credential of its own, shared with approvers only.
- In the node (`dist/nodes/`): `no-restricted-imports` for `redis` (redis-store.js, the shared breaker and lock in
  queue mode) and `node:fs` (guard-store.js, to read `EXECUTIONS_MODE_FILE`); `no-restricted-globals` for `process`
  (guard-store.js, to detect queue mode) and `setTimeout`/`clearTimeout` (redis-store.js, to bound every Redis command).
- In the bundled engine (`dist/engine/`): `no-restricted-imports` for `playwright-core`, `fflate`, `node:net`,
  `node:tls`, `node:dns/promises`, `node:fs/promises`, `node:os` and `node:path` (the browser connection, the
  private-network checks, downloads, the desktop runner's TLS connection); `no-restricted-globals` for `setTimeout`,
  `clearTimeout`, `setInterval` and `clearInterval` (time limits, and the lease of a desktop run).
- In the setup command (`dist/setup.mjs`, the package's bin, which n8n never loads): `no-dangerous-functions` for
  `spawn` (it runs n8n's own command line); `no-restricted-imports` for `node:child_process`, `node:fs`, `node:os`,
  `node:path`, `node:readline/promises`, `node:util`, `node:buffer`, `module` and `worker_threads` (the last from the
  bundled fflate); `no-restricted-globals` for `process`, `setTimeout` and `clearTimeout`.

## Security

Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) describes, not in an issue.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE). Please follow the
[Code of Conduct](CODE_OF_CONDUCT.md).
