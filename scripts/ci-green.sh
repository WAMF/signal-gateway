#!/usr/bin/env bash
# Release gate: pass only when the CI workflow (`ci.yml`) ran on a PUSH to `main` for this exact
# commit and that run ended `success`. A pull-request run, a run on another branch, or a run for another commit does not
# count. While a matching run is still queued or in progress, wait for it (a tag pushed right after a merge).
# Usage: scripts/ci-green.sh <owner/repo> <sha>
# Env: GH_TOKEN (actions: read). CI_GREEN_BRANCH (default main), CI_GREEN_EVENT (default push) exist for the local test
# of this script only; the release workflow does not set them. CI_GREEN_WAIT_TRIES (default 60), CI_GREEN_WAIT_SECONDS (30).
set -euo pipefail
repo="${1:?usage: ci-green.sh <owner/repo> <sha>}"
sha="${2:?usage: ci-green.sh <owner/repo> <sha>}"
branch="${CI_GREEN_BRANCH:-main}"
event="${CI_GREEN_EVENT:-push}"
tries="${CI_GREEN_WAIT_TRIES:-60}"
pause="${CI_GREEN_WAIT_SECONDS:-30}"

for ((i = 1; i <= tries; i++)); do
  # One line per CI run of this commit on the branch and event: "<status> <conclusion> <html_url>".
  runs="$(gh api "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$sha&branch=$branch&event=$event&per_page=100" \
    --jq ".workflow_runs[] | select(.head_sha == \"$sha\" and .head_branch == \"$branch\" and .event == \"$event\")
          | \"\(.status) \(.conclusion // \"none\") \(.html_url)\"")"
  if grep -q '^completed success ' <<<"$runs"; then
    echo "ci-green: ok, CI is green for $sha on $event to $branch: $(grep -m1 '^completed success ' <<<"$runs" | cut -d' ' -f3)"
    exit 0
  fi
  if grep -qvE '^completed ' <<<"$runs" && [[ -n "$runs" ]]; then
    echo "ci-green: CI for $sha is still running (try $i of $tries); waiting ${pause}s"
    sleep "$pause"
    continue
  fi
  break
done

echo "ci-green: refused. No green CI run for $sha on $event to $branch." >&2
if [[ -n "${runs:-}" ]]; then echo "ci-green: runs found:" >&2; echo "$runs" >&2; else echo "ci-green: no CI run found." >&2; fi
exit 1
