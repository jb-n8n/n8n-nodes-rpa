#!/usr/bin/env bash
# Which CI jobs a change needs: prints one `key=true|false` line per class, in a fixed order. ci.yml's `changes` job
# runs it and hands the lines to the other jobs; .github/scripts/test/changes.test.mjs tests it.
#
#   changes.sh            in CI: on a pull request, the paths its merge commit changes against the base (HEAD^1 HEAD);
#                         on any other event (a dispatch, the nightly run), or when that range cannot be computed or is
#                         empty, every class is true.
#   changes.sh --stdin    the paths on standard input, one per line, whatever the event (for the tests).
#
# A class lists the repository paths its job's builds and tests read, found by reading them (paths that leave their own
# package included), not guessed from folder names. A wrong `false` skips a test that should have run, so when in doubt
# a path belongs to a class. Renames count as both paths (--no-renames). The nightly run of ci.yml runs every class
# whatever this says: the safety net for a path a class misses.
set -euo pipefail
# Byte-wise globs: in a UTF-8 locale, bash 5.3's `*` does not match a path holding a byte that is not UTF-8.
export LC_ALL=C

KEYS="engine acceptance packages deploy browser_image images n8n_image control_db control_image control_e2e"

# input_of KEY PATH: is PATH an input of KEY's job?
input_of() {
  local key="$1" path="$2"
  case "$path" in
    # Every job: the install, the shared compiler settings, this workflow and its scripts, and .gitattributes (it changes
    # how every file below it is checked out, line endings included).
    package.json | pnpm-lock.yaml | pnpm-workspace.yaml | tsconfig.base.json | .npmrc | .github/workflows/ci.yml | .github/actions/* | .github/scripts/* | \
      .gitattributes | */.gitattributes) return 0 ;;
  esac
  # Prose is not code: no Markdown file is an input of these jobs. Read: no test of theirs opens one, no Dockerfile copies
  # one, and nothing they build embeds one. The engine, n8n_image, control_db and packages list their Markdown inputs below
  # (the README and guides the engine checks, AGENTS.md, the skill and the node package's README the image packs, the
  # control service's README its tests read); `packages` is every path, so the docs tests still run for any change.
  case "$path" in
    *.md)
      case "$key" in acceptance | deploy | browser_image | images | control_image | control_e2e) return 1 ;; esac ;;
  esac
  case "$key" in
    # The engine suite (packages/engine, no build): its own package and the workspace packages it imports (the sample
    # site, the gate); schema.test.ts and steps-check.test.ts read README.md, docs/samples, the step reference, two
    # guides and the node's templates; versions.test.ts reads the browser server's package.json and Stage.ps1;
    # e2e-sap-ui5 reads a sample-site fixture; control-protocol.test.ts reads RPA Control's protocol fixtures;
    # runner-text.ts reads the desktop runner's RunnerService.cs (the texts the engine parses out of its refusals) and
    # GridReader.cs (the table read's limit sentences); desktop-runner-version.test.ts reads the Windows package's
    # version (desktop/Directory.Build.props);
    # secrets.test.ts reads every .ts file in the repository.
    engine)
      case "$path" in
        packages/engine/* | sandbox/* | images/browser/gate/* | images/browser/server/package.json | \
          images/control/protocol/fixtures/* | desktop/runner/src/Rpa.Runner.Core/RunnerService.cs | \
          desktop/runner/src/Rpa.Runner.Core/Ui/GridReader.cs | desktop/Directory.Build.props | \
          desktop/installer/build/Stage.ps1 | packages/n8n-nodes-rpa/templates/* | README.md | docs/samples/* | \
          docs/reference/steps.md | docs/guides/move-a-bot.md | docs/onboarding/sap-lookalike.md | *.ts) return 0 ;;
      esac ;;
    # The offline acceptance suite (packages/eval/acceptance, no build): the engine's sources and test helpers, the node's
    # sources, test harness and templates, the eval package, the sample site, and the gate the engine imports.
    acceptance)
      case "$path" in
        packages/engine/* | packages/n8n-nodes-rpa/* | packages/eval/* | sandbox/* | images/browser/gate/*) return 0 ;;
      esac ;;
    # The other packages' tests and the Node test clauses of the root `test` script (deploy/scripts/test, and
    # images/control/test once that service lands): the node package's workflow-names.test.ts reads every tracked file
    # (git ls-files), so every change is an input. images/control/** is listed for the record; `*` already holds it.
    packages)
      case "$path" in
        images/control/* | *) return 0 ;;
      esac ;;
    # make -C deploy check: deploy/, and the installer the desktop runner module's Terraform test reads.
    deploy)
      case "$path" in
        deploy/* | desktop/installer/Install-Rpa.ps1) return 0 ;;
      esac ;;
    # The rpa-browser image (images/browser) and its docker tests: they connect with the engine's playwright-core
    # (packages/engine/package.json), and image.test.js reads the compose files and .env.example.
    browser_image)
      case "$path" in
        images/browser/* | packages/engine/package.json | docker-compose.yml | docker-compose.dev.yml | .env.example) return 0 ;;
      esac ;;
    # The native arm64 build of the same image: images/browser/ only.
    images)
      case "$path" in
        images/browser/*) return 0 ;;
      esac ;;
    # docker/n8n.Dockerfile, build context the repository root: what it copies (and .dockerignore, which decides that).
    n8n_image)
      case "$path" in
        docker/* | packages/* | sandbox/* | images/browser/gate/* | AGENTS.md | skills/* | docs/reference/steps.md | .dockerignore) return 0 ;;
      esac ;;
    # RPA Control's database tests (images/control): its schema, migrations, migration runner and their tests read
    # nothing outside images/control; the install and this workflow are in the list above.
    control_db)
      case "$path" in
        images/control/*) return 0 ;;
      esac ;;
    # The RPA Control image (images/control) and its docker tests: the Dockerfile copies the service and its migrations, and
    # test/image.test.js reads the Dockerfile and the lockfile; nothing outside images/control.
    control_image)
      case "$path" in
        images/control/*) return 0 ;;
      esac ;;
    # The end-to-end test through RPA Control (deploy/test/control-e2e.sh): the service, its protocol module and the
    # reference machine (images/control), the test's own files (deploy/test), the compose files it starts, the n8n image
    # it builds (docker/), and the n8n side of the route: docker/n8n.Dockerfile builds the node package from the whole of
    # packages/engine and packages/n8n-nodes-rpa (the engine is bundled into the node; the credentials, the node's
    # policy and the step descriptions are all part of a run), so both packages are inputs, as they are of n8n_image.
    control_e2e)
      case "$path" in
        images/control/* | deploy/test/* | docker-compose.yml | docker-compose.queue.yml | docker/* | packages/engine/* | \
          packages/n8n-nodes-rpa/*) return 0 ;;
      esac ;;
    *)
      echo "changes.sh: unknown class $key" >&2
      exit 2 ;;
  esac
  return 1
}

all() {
  local key
  for key in $KEYS; do echo "$key=$1"; done
}

# classify: NUL-separated paths on standard input.
classify() {
  local path key hit
  local -a paths=()
  # The last path may have no separator after it.
  while IFS= read -r -d '' path || [ -n "$path" ]; do
    [ -n "$path" ] && paths+=("$path")
  done
  if [ "${#paths[@]}" -eq 0 ]; then
    echo "changes.sh: no changed paths: every class is true" >&2
    all true
    return
  fi
  for key in $KEYS; do
    hit=false
    for path in "${paths[@]}"; do
      if input_of "$key" "$path"; then hit=true; break; fi
    done
    echo "$key=$hit"
  done
}

if [ "${1:-}" = --stdin ]; then
  tr '\n' '\0' | classify
  exit 0
fi
[ "$#" -eq 0 ] || { echo "usage: changes.sh [--stdin]" >&2; exit 2; }

event="${EVENT:-}"
if [ "$event" != pull_request ]; then
  echo "changes.sh: event '${event}' is not a pull request: every class is true" >&2
  all true
  exit 0
fi
# A pull request's checkout is its merge commit: HEAD^1 is the base, HEAD^2 the pull request's head. Without both, HEAD
# is not that merge commit and HEAD^1 HEAD would be the wrong range.
if ! git rev-parse -q --verify 'HEAD^1^{commit}' >/dev/null || ! git rev-parse -q --verify 'HEAD^2^{commit}' >/dev/null; then
  echo "changes.sh: HEAD is not a pull request's merge commit with both parents fetched: every class is true" >&2
  all true
  exit 0
fi
if ! changed="$(git diff --no-renames --name-only -z 'HEAD^1' HEAD | tr '\0' '\n')"; then
  echo "changes.sh: git diff failed: every class is true" >&2
  all true
  exit 0
fi
printf '%s\n' "$changed" | sed 's/^/changed: /' >&2
printf '%s' "$changed" | tr '\n' '\0' | classify
