#!/usr/bin/env bash
set -euo pipefail

test "$GITHUB_REPOSITORY" = ttokutake/photo-backup
test "$GITHUB_REPOSITORY_ID" = 1517742452
case "$GITHUB_EVENT_NAME" in
  push) workflow=ci ;;
  workflow_dispatch|schedule) workflow=access-audit ;;
  *) exit 1 ;;
esac
test "$GITHUB_REF" = refs/heads/main
test "$GITHUB_REF_PROTECTED" = true
test "$GITHUB_RUN_ATTEMPT" = 1
test "${RUNNER_DEBUG:-}" != 1
test "$GITHUB_WORKFLOW_REF" = "$GITHUB_REPOSITORY/.github/workflows/$workflow.yml@$GITHUB_REF"
test "$GITHUB_WORKFLOW_SHA" = "$GITHUB_SHA"
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
test "$(git rev-parse --show-object-format)" = sha1
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"

repo="repos/$GITHUB_REPOSITORY"
runs="$repo/actions/runs?branch=main&event=dynamic&head_sha=$GITHUB_SHA"
for attempt in {1..60}; do
  result=$(gh api "$runs" | jq -er --arg sha "$GITHUB_SHA" '
    [.workflow_runs[] | select(.path == "dynamic/github-code-scanning/codeql" and .name == "Push on main")] |
    if length == 0 then "waiting"
    elif length == 1 then
      .[0] |
      if .head_sha == $sha and .head_branch == "main" and .event == "dynamic" and .run_attempt == 1
      then if .conclusion == "success" then .id else .conclusion // "waiting" end else "unexpected" end
    else "ambiguous" end')
  case "$result" in
    [1-9]*) break ;;
    waiting) sleep 10 ;;
    *) exit 1 ;;
  esac
done
[[ "$result" =~ ^[1-9][0-9]*$ ]]
gh api "$repo/actions/runs/$result/jobs" | jq -e --arg sha "$GITHUB_SHA" '
  .total_count == (.jobs | length) and
  ([.jobs[] | select(.head_sha == $sha and .conclusion == "success") | .name] | sort)
    == ["Analyze (actions)", "Analyze (javascript-typescript)"]' >/dev/null
# 別の配信元となる Cloudflare Workers and Pages GitHub App を拒否する。
test "$(gh api "$repo/commits/$GITHUB_SHA/check-runs?app_id=85455&filter=all" --jq .total_count)" = 0
test "$(gh api "$repo/commits/main" --jq .sha)" = "$GITHUB_SHA"
if [[ -n ${PHOTO_BACKUP_CLEAR_TRIAL_HEAD:-} ]]; then
  test "$GITHUB_EVENT_NAME" = push
  test "$GITHUB_ACTOR" = ttokutake
  test "$GITHUB_TRIGGERING_ACTOR" = ttokutake
  test -z "${PHOTO_BACKUP_MODE:-}${PHOTO_BACKUP_RESET_HEAD:-}"
  [[ "$PHOTO_BACKUP_CLEAR_TRIAL_HEAD" =~ ^[0-9a-f]{40}$ ]]
  parents=$(git cat-file commit HEAD | sed -n '/^$/q; s/^parent //p')
  test "$parents" = "$(printf '%s\n%s' 2e3f1976f4d0fadf50139facffcc4da8357a24ff "$PHOTO_BACKUP_CLEAR_TRIAL_HEAD")"
  echo "trial_head=$PHOTO_BACKUP_CLEAR_TRIAL_HEAD" >> "$GITHUB_OUTPUT"
fi
echo "sha=$GITHUB_SHA" >> "$GITHUB_OUTPUT"
