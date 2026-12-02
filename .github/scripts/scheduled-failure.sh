#!/usr/bin/env bash
# A scheduled run that did not pass opens an issue, or comments on the open issue of the same title, with the run's link
# and the jobs that did not succeed. GitHub itself tells only whoever last edited the cron line, so this is how anyone
# learns of it. The last job of each workflow with a `schedule:` trigger calls it on a scheduled run when one of its
# needs did not succeed; .github/scripts/test/scheduled-failure.test.mjs holds every such workflow to that.
#
#   scheduled-failure.sh "<issue title>" "<what ran>"   the body starts "The <what ran> did not pass: <run link>"
#
# Environment: NEEDS (the job's toJSON(needs)), RUN_URL, and for gh: GH_TOKEN (issues: write) and GH_REPO.
set -euo pipefail

title="${1:?usage: scheduled-failure.sh <issue title> <what ran>}"
what="${2:?usage: scheduled-failure.sh <issue title> <what ran>}"
: "${NEEDS:?NEEDS must hold the job's toJSON(needs)}" "${RUN_URL:?RUN_URL must hold the run's link}"

failed="$(jq -r 'to_entries[] | select(.value.result != "success") | "- `\(.key)`: \(.value.result)"' <<<"$NEEDS")"
body="$(printf 'The %s did not pass: %s\n\nJobs that did not succeed:\n%s\n' "$what" "$RUN_URL" "$failed")"
# The search is fuzzy; only an open issue with exactly this title is the one to comment on.
number="$(gh issue list --state open --search "\"$title\" in:title" --json number,title | jq -r --arg title "$title" '[.[] | select(.title == $title)][0].number // empty')"
if [ -n "$number" ]; then
  gh issue comment "$number" --body "$body"
else
  gh issue create --title "$title" --body "$body"
fi
