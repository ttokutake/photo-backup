#!/usr/bin/env bash
set -euo pipefail
# 認証情報も通信も使わない。両コマンドは同じシェルプロセス内で模擬する。
git() {
  case "$*" in
    "cat-file commit HEAD") printf "parent %s\nparent %s\n\n" "$base" "$head" ;;
    "rev-parse HEAD") echo "$GITHUB_SHA" ;;
    "rev-parse --show-object-format") echo sha1 ;;
    *) return 1 ;;
  esac
}
gh() {
  case "$2" in
    */actions/runs\?branch=main\&event=dynamic\&head_sha="$GITHUB_SHA")
      if [ "$count" = 2 ]; then extra=',{"id":123,"path":"dynamic/github-code-scanning/codeql","name":"Push on main"}'; else extra=""; fi
      printf '{"workflow_runs":[{"id":123,"path":"dynamic/github-code-scanning/codeql","name":"Push on main","head_sha":"%s","event":"dynamic","head_branch":"main","run_attempt":%s,"conclusion":"%s"}%s]}\n' \
        "$run_sha" "$attempt_no" "$result_code" "$extra" ;;
    */actions/runs/123/jobs)
      printf '{"total_count":2,"jobs":[{"name":"Analyze (actions)","head_sha":"%s","conclusion":"success"},{"name":"Analyze (javascript-typescript)","head_sha":"%s","conclusion":"%s"}]}' "$run_sha" "$run_sha" "$js" ;;
    */check-runs\?app_id=85455\&filter=all) echo "$builds" ;;
    */commits/main) echo "$main" ;;
    *) return 1 ;;
  esac
}
export -f git gh
export GITHUB_REPOSITORY=ttokutake/photo-backup GITHUB_REPOSITORY_ID=1517742452
export GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=push GITHUB_REF_PROTECTED=true
export GITHUB_RUN_ATTEMPT=1 GITHUB_WORKFLOW_REF="$GITHUB_REPOSITORY/.github/workflows/ci.yml@$GITHUB_REF"
export GITHUB_SHA=$(printf 'a%.0s' {1..40})
export GITHUB_WORKFLOW_SHA="$GITHUB_SHA" RUNNER_DEBUG=0
export run_sha="$GITHUB_SHA" count=1 js=success attempt_no=1 result_code=success builds=0 main="$GITHUB_SHA"
export GITHUB_OUTPUT=$(mktemp)
trap 'rm -f "$GITHUB_OUTPUT"' EXIT
bash infra/check-main.sh
test "$(cat "$GITHUB_OUTPUT")" = "sha=$GITHUB_SHA"
for failure in js=skipped RUNNER_DEBUG=1 run_sha=other main=other builds=1 result_code=failure count=2 attempt_no=2 GITHUB_RUN_ATTEMPT=2 GITHUB_REF=other GITHUB_EVENT_NAME=pull_request GITHUB_REF_PROTECTED=false; do
  : > "$GITHUB_OUTPUT"
  if env "$failure" bash infra/check-main.sh; then exit 1; fi
  test ! -s "$GITHUB_OUTPUT"
done
GITHUB_EVENT_NAME=workflow_dispatch GITHUB_WORKFLOW_REF="$GITHUB_REPOSITORY/.github/workflows/access-audit.yml@$GITHUB_REF" bash infra/check-main.sh
GITHUB_EVENT_NAME=schedule GITHUB_WORKFLOW_REF="$GITHUB_REPOSITORY/.github/workflows/access-audit.yml@$GITHUB_REF" bash infra/check-main.sh

export base=2e3f1976f4d0fadf50139facffcc4da8357a24ff head=$(printf 'b%.0s' {1..40})
export PHOTO_BACKUP_CLEAR_TRIAL_HEAD="$head" GITHUB_ACTOR=ttokutake GITHUB_TRIGGERING_ACTOR=ttokutake
: > "$GITHUB_OUTPUT"
bash infra/check-main.sh
grep -qx "trial_head=$head" "$GITHUB_OUTPUT"
for failure in head="$base" base="$head" PHOTO_BACKUP_CLEAR_TRIAL_HEAD=bad PHOTO_BACKUP_MODE=publish PHOTO_BACKUP_RESET_HEAD="$head" GITHUB_RUN_ATTEMPT=2 GITHUB_ACTOR=other GITHUB_TRIGGERING_ACTOR=other; do
  : > "$GITHUB_OUTPUT"
  if env "$failure" bash infra/check-main.sh; then exit 1; fi
  test ! -s "$GITHUB_OUTPUT"
done
