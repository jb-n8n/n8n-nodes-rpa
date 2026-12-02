#!/usr/bin/env bash
# The secret scans of CI, run from the root of a checkout that has the full history (fetch-depth: 0).
#   gitleaks-scan.sh scope         what the run is about (the required check "gitleaks" in ci.yml):
#     pull_request                 the pull request's own commits: everything reachable from its head but not from the base branch
#     push, workflow_dispatch on main   the whole history of main
#     workflow_dispatch on another ref  the commits between its merge base with origin/main and the ref
#   gitleaks-scan.sh all-branches  every branch and tag (gitleaks-all-branches.yml); on a finding it names the branch and the commit
# Environment: EVENT_NAME (github.event_name), REF_NAME (github.ref_name), and for pull requests BASE_REF
# (github.base_ref) and HEAD_SHA (github.event.pull_request.head.sha). GITLEAKS_REPO overrides the directory to scan.
# --redact stays on: nothing here ever prints a secret. The checkout is mounted read-only.
set -euo pipefail

image="ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f"
repo="${GITLEAKS_REPO:-$PWD}"
mode="${1:?usage: gitleaks-scan.sh scope|all-branches}"
cd "$repo"

report_dir="$(mktemp -d)"
trap 'rm -rf "$report_dir"' EXIT
chmod 777 "$report_dir" # the container's user writes the report here

# gitleaks exits 0 with "0 commits scanned" when the git call under it fails (seen: "Stopping at filesystem boundary"),
# which would be a silent pass; so an error line in its log, or no commit scanned from a range that has commits, fails.
scan() { # scan <git log options>
  local rc=0 log="$report_dir/scan.log" expected
  docker run --rm -v "$repo:/repo:ro" -v "$report_dir:/out" "$image" \
    git /repo --config /repo/.gitleaks.toml --redact --no-banner --no-color --verbose \
    --report-format json --report-path /out/report.json --log-opts="$1" 2>&1 | tee "$log" && rc=0 || rc="${PIPESTATUS[0]}"
  if grep -qE ' ERR ' "$log"; then
    echo "::error::the scanner logged an error; the scan did not run as intended"
    return 3
  fi
  # shellcheck disable=SC2086 # $1 is a revision range or --all
  expected="$(git rev-list --count $1)"
  if [ "$expected" -gt 0 ] && grep -q ' 0 commits scanned' "$log"; then
    echo "::error::no commit was scanned from a range of $expected commits; the scan did not run as intended"
    return 3
  fi
  return "$rc"
}

case "$mode" in
  scope)
    event="${EVENT_NAME:?EVENT_NAME is required}"
    case "$event" in
      pull_request)
        # The checkout is GitHub's merge commit of the pull request; the range is taken from the head commit and the
        # base branch instead, so it holds exactly the pull request's commits, including ones a later commit undoes.
        base="origin/${BASE_REF:?BASE_REF is required}"
        head="${HEAD_SHA:?HEAD_SHA is required}"
        git rev-parse --verify --quiet "$base^{commit}" >/dev/null || { echo "::error::$base is not in the checkout (fetch-depth: 0?)"; exit 2; }
        git rev-parse --verify --quiet "$head^{commit}" >/dev/null || { echo "::error::$head is not in the checkout"; exit 2; }
        echo "Scanning the commits of the pull request: $base..$head"
        scan "$base..$head"
        ;;
      push | workflow_dispatch)
        if [ "${REF_NAME:?REF_NAME is required}" = main ]; then
          echo "Scanning the whole history of main"
          scan "HEAD"
        else
          # A run started by hand on another ref behaves like a pull request into main.
          git rev-parse --verify --quiet "origin/main^{commit}" >/dev/null || { echo "::error::origin/main is not in the checkout (fetch-depth: 0?)"; exit 2; }
          echo "Scanning the commits of $REF_NAME that are not on main: origin/main..HEAD"
          scan "origin/main..HEAD"
        fi
        ;;
      *)
        echo "::error::no scan scope is defined for the event $event"
        exit 2
        ;;
    esac
    ;;
  all-branches)
    status=0
    scan "--all" || status=$?
    if [ "$status" -ne 0 ] && [ -s "$report_dir/report.json" ]; then
      echo "::group::Findings by branch (values are redacted)"
      jq -r '.[] | [.Commit, .RuleID, .File, .StartLine] | @tsv' "$report_dir/report.json" | sort -u |
        while IFS=$'\t' read -r commit rule file line; do
          branches="$(git for-each-ref --contains "$commit" --format='%(refname)' refs/remotes refs/heads refs/tags | grep -v '/HEAD$' | sed -E 's#^refs/(heads|remotes)/##' | paste -sd, -)"
          echo "::error title=Secret scan finding::rule $rule at $file:$line in commit $commit, on: ${branches:-no branch}"
        done
      echo "::endgroup::"
    fi
    exit "$status"
    ;;
  *)
    echo "usage: gitleaks-scan.sh scope|all-branches" >&2
    exit 2
    ;;
esac
