#!/usr/bin/env bash
# The secret scans of CI, run from the root of a checkout that has the full history (fetch-depth: 0).
#   gitleaks-scan.sh scope         what the run is about (the required check "gitleaks" in ci.yml):
#     pull_request                 the pull request's own commits: everything reachable from its head but not from the base branch
#     push, schedule, workflow_dispatch on main   the whole history of main (schedule: the nightly run of ci.yml)
#     workflow_dispatch on another ref  the commits between its merge base with origin/main and the ref
#   gitleaks-scan.sh all-branches  every branch and tag (gitleaks-all-branches.yml); on a finding it names the branch and the commit
# Environment: EVENT_NAME (github.event_name), REF_NAME (github.ref_name), and for pull requests BASE_REF
# (github.base_ref) and HEAD_SHA (github.event.pull_request.head.sha). GITLEAKS_REPO overrides the directory to scan.
# --redact stays on and findings are printed from the report without the value: nothing here ever prints a secret. The
# checkout is mounted read-only.
set -euo pipefail

image="ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f"
repo="${GITLEAKS_REPO:-$PWD}"
mode="${1:?usage: gitleaks-scan.sh scope|all-branches}"
cd "$repo"

report_dir="$(mktemp -d)"
trap 'rm -rf "$report_dir"' EXIT
# No chmod: the image runs as root, which can write to this private folder.

# Every range is read with merges diffed against their first parent: plain `git log -p` prints no diff for a merge, so a
# file added while merging main into a branch, or a value written in while resolving a conflict, would not be scanned.
# --text makes git print a diff for a file that .gitattributes marks -diff and for a text file with a NUL byte.
log_opts="--diff-merges=first-parent --text"

# One ::error line per finding, from the report: rule, file, line and commit; never the value. @tsv escapes line breaks
# in a file name, so a name cannot start a workflow command. $1: "branches" to add the refs holding each commit.
print_findings() {
  jq -r '.[] | [.RuleID, .File, .StartLine, .Commit] | @tsv' "$report_dir/report.json" | sort -u |
    while IFS=$'\t' read -r rule file line commit; do
      where=""
      if [ "${1:-}" = branches ]; then
        where=", on: $(git for-each-ref --contains "$commit" --format='%(refname)' refs/remotes refs/heads refs/tags | grep -v '/HEAD$' | paste -sd, -)"
      fi
      echo "::error title=Secret scan finding::rule $rule at $file:$line in commit $commit$where"
    done
}

# gitleaks exits 0 with "0 commits scanned" when the git call under it fails (seen: "Stopping at filesystem boundary"),
# which would be a silent pass. So the scan fails (exit 3) when the log holds an error line, has no "N commits scanned"
# line, or says 0 for a range that has commits adding text lines (gitleaks scans only those: not a commit that only
# deletes, renames, changes a binary file or a mode, or is empty). The count uses the scan's own log options.
scan() { # scan <revision range>; $2 = "branches" to name the refs of each finding
  local rc=0 log="$report_dir/scan.log" expected scanned
  # shellcheck disable=SC2086 # $log_opts and $1 are a few words the script builds itself
  expected="$(git log $log_opts --format='@%H' --numstat $1 | awk '/^@/ {c=$0; next} $1 ~ /^[0-9]+$/ && $1 > 0 {s[c]=1} END {n=0; for (k in s) n++; print n}')"
  docker run --rm -v "$repo:/repo:ro" -v "$report_dir:/out" "$image" \
    git /repo --config /repo/.gitleaks.toml --redact --no-banner --no-color \
    --report-format json --report-path /out/report.json --log-opts="$log_opts $1" 2>&1 | tee "$log" && rc=0 || rc="${PIPESTATUS[0]}"
  if [ "$rc" -ne 0 ] && [ -s "$report_dir/report.json" ]; then
    print_findings "${2:-}"
  fi
  if grep -qE ' ERR ' "$log"; then
    echo "::error::the scanner logged an error; the scan did not run as intended"
    return 3
  fi
  scanned="$(grep -oE '[0-9]+ commits? scanned' "$log" | head -n 1 | grep -oE '^[0-9]+' || true)"
  if [ -z "$scanned" ]; then
    echo "::error::the scanner did not say how many commits it scanned; the scan did not run as intended"
    return 3
  fi
  if [ "$expected" -gt 0 ] && [ "$scanned" -eq 0 ]; then
    echo "::error::no commit was scanned from a range with $expected commits that add text; the scan did not run as intended"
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
        base="refs/remotes/origin/${BASE_REF:?BASE_REF is required}"
        head="${HEAD_SHA:?HEAD_SHA is required}"
        git rev-parse --verify --quiet "$base^{commit}" >/dev/null || { echo "::error::$base is not in the checkout (fetch-depth: 0?)"; exit 2; }
        git rev-parse --verify --quiet "$head^{commit}" >/dev/null || { echo "::error::$head is not in the checkout"; exit 2; }
        echo "Scanning the commits of the pull request: $base..$head"
        scan "$base..$head"
        ;;
      push | workflow_dispatch | schedule)
        if [ "${REF_NAME:?REF_NAME is required}" = main ]; then
          echo "Scanning the whole history of main"
          scan "HEAD"
        else
          # A run started by hand on another ref behaves like a pull request into main.
          git rev-parse --verify --quiet "refs/remotes/origin/main^{commit}" >/dev/null || { echo "::error::origin/main is not in the checkout (fetch-depth: 0?)"; exit 2; }
          echo "Scanning the commits of $REF_NAME that are not on main: refs/remotes/origin/main..HEAD"
          scan "refs/remotes/origin/main..HEAD"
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
    scan "--all" branches || status=$?
    exit "$status"
    ;;
  *)
    echo "usage: gitleaks-scan.sh scope|all-branches" >&2
    exit 2
    ;;
esac
