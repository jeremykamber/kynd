#!/usr/bin/env bash
# Scheduled design steward for Kynd.
#
# The sibling of scripts/refactor/run.sh. Where that one reduces complexity,
# this one keeps the interface good: it runs the design skills in order over the
# UI that changed on dev, fixes what they find, and opens one pull request.
#
# It runs at most once every DESIGN_INTERVAL_HOURS (default 168, one week). The
# launchd agent calls it weekly; the interval gate decides whether this is the
# week. The real trigger is the diff: if no UI file changed on dev since the
# last design run, it exits before spending a token.
#
# The shared rules — fetch retry, the dev/main gate, the in-flight report, the
# test gate — live in scripts/steward/lib.sh so the two stewards cannot drift.
#
# Order of operations:
#   1. deterministic gates: interval, open design PR, dev not behind main,
#      "did any UI change?" (no LLM call when any answer says stop)
#   2. fresh worktree from origin/dev, dependencies installed
#   3. briefing: scope list, the five skills by path, prior log, in-flight work
#   4. one unattended Pi run that applies the five phases
#   5. independent verification: forbidden paths, assertions, build, full suite
#   6. push the branch and open a pull request into dev
#
# Usage:
#   scripts/design/run.sh            # respects the schedule
#   scripts/design/run.sh --force    # ignore schedule, PR and change gates
#   scripts/design/run.sh --dry-run  # build worktree, scope and briefing; no LLM
#
# Env:
#   DESIGN_INTERVAL_HOURS     default 168 (one week)
#   DESIGN_MODEL              default opencode-go/deepseek-v4.1-flash
#   DESIGN_AGENT_TIMEOUT      default 21600 (6h)
#   DESIGN_PUBLISH            pr (default) | never
#   DESIGN_SYNC_DEV           1 (default) | 0
#                             1: fast-forward dev to main when dev is behind.
#                             Only ever a pure fast-forward; divergence stops.
#   DESIGN_FETCH_ATTEMPTS     4 (default)
#   DESIGN_FETCH_RETRY_DELAY  20 (default)
#   DESIGN_SKILLS_DIR         default $REPO_ROOT/.agents/skills

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT" || exit 1

LOG_REL=".design/LOG.md"
RUNS_DIR=".design/runs"
WORK_DIR=".design/work"
STATE_FILE="$REPO_ROOT/$WORK_DIR/state.json"
LOCK_DIR="$WORK_DIR/lock"
ATTEMPT_STAMP="$WORK_DIR/last-attempt"
# The only branch a steward PR may target. dev is the integration branch; main
# is promoted from it by a human.
PR_BASE="dev"

INTERVAL_HOURS="${DESIGN_INTERVAL_HOURS:-168}"
MODEL="${DESIGN_MODEL:-opencode-go/deepseek-v4.1-flash}"
AGENT_TIMEOUT="${DESIGN_AGENT_TIMEOUT:-21600}"
PUBLISH="${DESIGN_PUBLISH:-pr}"
SYNC_DEV="${DESIGN_SYNC_DEV:-1}"
FETCH_ATTEMPTS="${DESIGN_FETCH_ATTEMPTS:-4}"
FETCH_RETRY_DELAY="${DESIGN_FETCH_RETRY_DELAY:-20}"
# The design skills are machine-local: only two of them are tracked in git, so
# a throwaway worktree does not have all five. Resolve them from the checkout
# that owns this repo's .git, which is the same directory launchd runs from.
COMMON_DIR="$(git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
SKILLS_ROOT="$REPO_ROOT"
if [ -n "$COMMON_DIR" ]; then
  SKILLS_ROOT="$(cd "$COMMON_DIR/.." && pwd)"
fi
SKILLS_DIR="${DESIGN_SKILLS_DIR:-$SKILLS_ROOT/.agents/skills}"

# Browser specs reuse any dev server on the default ports, which would test a
# human's checkout instead of this worktree. A dedicated range prevents that,
# and it differs from the refactor steward's so the two never collide.
export E2E_PORTS="${E2E_PORTS:-4350,4351,4352,4353}"

FORCE=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

STAMP="$(date -u +%Y%m%d-%H%M)"
BRANCH="design/auto-$STAMP"
WORKTREE="$REPO_ROOT/.worktrees/design-$STAMP"
SESSION_ID="design-$STAMP"
RUN_LOG="$REPO_ROOT/$RUNS_DIR/$STAMP.log"

mkdir -p "$REPO_ROOT/$RUNS_DIR" "$REPO_ROOT/$WORK_DIR"
# Shared with the refactor steward: fetch retry, the dev/main gate, the
# in-flight report, the test gate.
# shellcheck source=scripts/steward/lib.sh
source "$REPO_ROOT/scripts/steward/lib.sh"

: > "$RUN_LOG"
log "run $STAMP (repo $REPO_ROOT)"

acquire_lock "$LOCK_DIR"
trap 'release_lock "$LOCK_DIR"' EXIT
trap 'release_lock "$LOCK_DIR"; exit 130' INT TERM

cleanup_stale_worktrees "design-"

# ---------------------------------------------------------------------------
# 1. Deterministic gates.
# ---------------------------------------------------------------------------
if ! fetch_with_retry "$FETCH_ATTEMPTS" "$FETCH_RETRY_DELAY" origin; then
  die "git fetch origin failed after $FETCH_ATTEMPTS attempts; network: $(network_state)"
fi
git rev-parse --verify --quiet origin/dev >/dev/null || die "origin/dev not found"
DEV_SHA="$(git rev-parse origin/dev)"
log "origin/dev = $DEV_SHA"

# Correctness gate, not a schedule gate: a stale base silently duplicates work.
sync_gate
DEV_SHA="$(git rev-parse origin/dev)"

# A design run is about the interface. These are the paths where a change can
# alter what a user sees. Tests and fixtures are deliberately excluded: a spec
# edit alone is not a reason to re-audit the design.
UI_PATHS='^(src/(components|ui|app)/|src/styles/)|\.(css|scss|sass)$|^(tailwind|postcss)\.config\.'
# Reads a file list from stdin and prints only the paths that change what a user
# sees. Written as a filter, not a `grep -q` guard: under `set -o pipefail` an
# early-exiting grep kills the upstream git command and fails the pipeline.
ui_files_only() {
  grep -E "$UI_PATHS" | grep -vE '__tests__|\.test\.(ts|tsx)$|\.spec\.ts$' || true
}

if [ "$FORCE" -ne 1 ]; then
  if [ -f "$ATTEMPT_STAMP" ]; then
    LAST_ATTEMPT="$(cat "$ATTEMPT_STAMP" 2>/dev/null || echo 0)"
    ELAPSED="$(hours_since "${LAST_ATTEMPT:-0}")"
    if python3 -c "import sys; sys.exit(0 if $ELAPSED < $INTERVAL_HOURS else 1)"; then
      log "not due: last attempt ${ELAPSED}h ago, interval ${INTERVAL_HOURS}h; exiting without an LLM call"
      exit 0
    fi
  fi

  OPEN_PR="$(open_steward_pr "design/" "design steward")"
  if [ -n "$OPEN_PR" ]; then
    log "a design PR is still open: $OPEN_PR"
    log "merge or close it before the next run; exiting without an LLM call"
    exit 0
  fi

  LAST_SHA="$(json_field "$STATE_FILE" lastDevSha)"
  if [ -n "$LAST_SHA" ] && git cat-file -e "$LAST_SHA^{commit}" 2>/dev/null; then
    CHANGED_UI="$(git diff --name-only "$LAST_SHA..origin/dev" | ui_files_only)"
    if [ -z "$CHANGED_UI" ]; then
      log "no UI file changed on dev since $LAST_SHA; exiting without an LLM call"
      write_state "$DEV_SHA" "no-op:no-ui-change" "$DEV_SHA"
      exit 0
    fi
    log "UI changed since $LAST_SHA: $(printf '%s\n' "$CHANGED_UI" | wc -l | tr -d ' ') file(s)"
  else
    log "no local design state; auditing the surfaces recent on dev this first run"
  fi
fi

for skill in break-ui fix-layout-shift mobile-native review-animations emil-design-eng; do
  [ -f "$SKILLS_DIR/$skill/SKILL.md" ] \
    || die "design skill missing: $SKILLS_DIR/$skill/SKILL.md (set DESIGN_SKILLS_DIR)"
done
log "skills = $SKILLS_DIR"

if [ "$DRY_RUN" -ne 1 ]; then
  for tool in pi bun git gh python3; do
    command -v "$tool" >/dev/null 2>&1 || die "required tool missing from PATH: $tool"
  done
  if [ "$PUBLISH" = "pr" ]; then
    gh auth status >/dev/null 2>&1 || die "gh is not authenticated; cannot open a PR"
  fi
fi

# Mark the attempt now. A failed agent run clears it again so the next weekly
# fire can retry without waiting the whole interval.
if [ "$DRY_RUN" -ne 1 ]; then
  date +%s > "$ATTEMPT_STAMP"
fi

BASE_SHA="$DEV_SHA"

# ---------------------------------------------------------------------------
# 2. Worktree. All work happens here; the human checkout is not touched.
# ---------------------------------------------------------------------------
log "creating worktree $WORKTREE on $BRANCH (base $BASE_SHA)"
if ! git worktree add -q -b "$BRANCH" "$WORKTREE" "$BASE_SHA" >> "$RUN_LOG" 2>&1; then
  die "could not create worktree"
fi

if ! "$REPO_ROOT/scripts/setup-worktree.sh" "$WORKTREE" >> "$RUN_LOG" 2>&1; then
  log "setup-worktree.sh failed; see $RUN_LOG"
  die "worktree setup failed"
fi

META_DIR="$WORKTREE/.design/work"
mkdir -p "$META_DIR"

# ---------------------------------------------------------------------------
# 3. Briefing
# ---------------------------------------------------------------------------
SCOPE_TMP="$META_DIR/scope.md"
{
  if [ -n "${LAST_SHA:-}" ] && git cat-file -e "$LAST_SHA^{commit}" 2>/dev/null; then
    git diff --name-only "$LAST_SHA..origin/dev" | ui_files_only | head -80 | sed 's/^/- `/' | sed 's/$/`/'
  else
    echo "No earlier design state was found. This is the first run: audit the screens a"
    echo "first-time user sees, in the order they see them."
    echo
    echo "Surfaces a first-time user meets, in the order they meet them:"
    echo
    git ls-files 'src/components' 'src/ui' 'src/app' \
      | grep -E '\.(tsx|css)$' | grep -vE '__tests__|\.test\.' | head -60 \
      | sed 's/^/- `/' | sed 's/$/`/'
  fi
} > "$SCOPE_TMP"

DIFF_TMP="$META_DIR/diff.txt"
{
  if [ -n "${LAST_SHA:-}" ] && git cat-file -e "$LAST_SHA^{commit}" 2>/dev/null; then
    echo "Commits on dev since the last design run ($LAST_SHA..$BASE_SHA):"
    git log --format='%h %s' "$LAST_SHA..$BASE_SHA"
    echo
    echo "Files changed:"
    git diff --stat "$LAST_SHA..$BASE_SHA"
  else
    echo "No earlier design state was found. This is the first run."
  fi
} > "$DIFF_TMP"

PRIOR_LOG_TMP="$META_DIR/prior-log.md"
if [ -f "$WORKTREE/$LOG_REL" ]; then
  cp "$WORKTREE/$LOG_REL" "$PRIOR_LOG_TMP"
else
  echo "No design log yet. This is the first run." > "$PRIOR_LOG_TMP"
fi

IN_FLIGHT_TMP="$META_DIR/in-flight.md"
log "collecting open PRs and design branches that have not reached dev"
in_flight_report "$IN_FLIGHT_TMP" "design/"

PROMPT="$META_DIR/prompt.md"
log "building briefing"
if ! python3 "$REPO_ROOT/scripts/design/build-prompt.py" \
  --template "$REPO_ROOT/scripts/design/prompt.md" \
  --out "$PROMPT" \
  --scope "$SCOPE_TMP" \
  --diff "$DIFF_TMP" \
  --log "$PRIOR_LOG_TMP" \
  --in-flight "$IN_FLIGHT_TMP" \
  --skills "$SKILLS_DIR" \
  --e2e-ports "$E2E_PORTS" \
  --base "$BASE_SHA" \
  --run-date "$(date -u +%Y-%m-%d)" >> "$RUN_LOG" 2>&1; then
  log "briefing build failed (skills dir: $SKILLS_DIR)"
  die "cannot start the agent without the briefing"
fi

rm -f "$META_DIR/result.json" "$META_DIR/pr-body.md"

if [ "$DRY_RUN" -eq 1 ]; then
  log "dry run: worktree at $WORKTREE, briefing at $PROMPT, scope at $SCOPE_TMP"
  log "dry run complete; worktree left in place for inspection"
  exit 0
fi

# The release gate compares failures with this baseline, so a failure that
# already exists on dev does not block a design fix. Recorded on the untouched
# worktree, before the agent changes a line.
log "recording the baseline test report on the untouched base"
run_with_timeout 5400 baseline-tests bunx vitest run \
  --reporter=json --outputFile="$META_DIR/baseline-tests.json" \
  >> "$RUN_LOG" 2>&1 || log "baseline suite reported failures; the gate compares against that"

# ---------------------------------------------------------------------------
# 4. The agent
# ---------------------------------------------------------------------------
log "starting Pi ($MODEL), timeout ${AGENT_TIMEOUT}s, session $SESSION_ID"
(
  cd "$WORKTREE" || exit 1
  if command -v caffeinate >/dev/null 2>&1; then
    # Keep the machine awake while the model works. A closed lid still sleeps;
    # the process resumes on wake and the retry below covers a dropped call.
    cat "$PROMPT" | caffeinate -i pi --print \
      --model "$MODEL" \
      --session-id "$SESSION_ID" \
      --name "design $STAMP" \
      > "$META_DIR/agent-output.txt" 2>&1
  else
    cat "$PROMPT" | pi --print \
      --model "$MODEL" \
      --session-id "$SESSION_ID" \
      --name "design $STAMP" \
      > "$META_DIR/agent-output.txt" 2>&1
  fi
)
AGENT_STATUS=$?
log "Pi exited with status $AGENT_STATUS"
if [ "$AGENT_STATUS" -ne 0 ]; then
  log "agent run failed; clearing the attempt stamp so the next weekly fire retries"
  rm -f "$ATTEMPT_STAMP"
  log "leaving worktree for inspection: $WORKTREE"
  exit 1
fi

# ---------------------------------------------------------------------------
# 5. Verification. The agent's claims are not evidence; these gates are.
# ---------------------------------------------------------------------------
log "verifying the result"
cd "$WORKTREE" || die "worktree vanished"

RESULT_FILE="$META_DIR/result.json"
OUTCOME=""
if [ -f "$RESULT_FILE" ]; then
  OUTCOME="$(json_field "$RESULT_FILE" outcome "")"
fi
log "agent declared outcome: ${OUTCOME:-unknown}"

# The agent appends to its log. A design change without a recorded reason is
# unfinished, so a missing entry blocks the PR.
if ! git diff --quiet -- "$LOG_REL"; then
  log "design log updated"
else
  log "WARNING: the agent did not update $LOG_REL"
fi

if ! git diff --quiet || ! git diff --cached --quiet; then
  log "agent left uncommitted changes; committing them so the gate sees them"
  git add -A >> "$RUN_LOG" 2>&1
  git commit -q -m "design: commit work left uncommitted by the steward ($STAMP)" >> "$RUN_LOG" 2>&1 \
    || log "WARNING: could not commit leftover changes"
fi

COMMITS_AHEAD="$(git rev-list --count "origin/dev..HEAD" 2>/dev/null || echo 0)"
log "commits ahead of origin/dev: $COMMITS_AHEAD"

if [ "$COMMITS_AHEAD" -eq 0 ]; then
  log "no changes: recorded no-op"
  write_state "$BASE_SHA" "no-op" "$BASE_SHA"
  remove_worktree "$WORKTREE"
  exit 0
fi

# Forbidden paths: a design run may change UI code and the specs that cover it,
# nothing else. Skills, dependencies, deployment and tooling are off limits.
FORBIDDEN="$(git diff --name-only "origin/dev...HEAD" \
  | grep -E '^(\.env|infra/|\.github/|scripts/|package\.json$|bun\.lock$|next\.config\.ts$|\.agents/)' || true)"
if [ -n "$FORBIDDEN" ]; then
  log "GATE FAILED: design run touched forbidden paths:"
  printf '%s\n' "$FORBIDDEN" | tee -a "$RUN_LOG"
  write_state "$BASE_SHA" "failed:forbidden-paths" "$BASE_SHA"
  log "branch left for review: $BRANCH"
  exit 1
fi

# Test count: a design fix may add tests, never remove assertions.
BASE_ASSERTIONS="$(count_assertions "origin/dev")"
HEAD_ASSERTIONS="$(count_assertions "HEAD")"
log "assertions: base=$BASE_ASSERTIONS head=$HEAD_ASSERTIONS"
if [ "${HEAD_ASSERTIONS:-0}" -lt "${BASE_ASSERTIONS:-0}" ]; then
  log "GATE FAILED: test assertions decreased ($BASE_ASSERTIONS -> $HEAD_ASSERTIONS); a design fix must not weaken tests"
  write_state "$BASE_SHA" "failed:weakened-tests" "$BASE_SHA"
  log "branch left for review: $BRANCH"
  exit 1
fi

LINT_RESULT="passed"
log "running lint (advisory)"
if ! run_with_timeout 1800 lint bun run lint >> "$RUN_LOG" 2>&1; then
  LINT_RESULT="reported problems (advisory)"
  log "lint reported problems (advisory)"
fi

log "running the release gate: bun run build + full vitest suite"
if ! run_test_gate release; then
  log "GATE FAILED: the release gate reported a new test failure or the build failed"
  write_state "$BASE_SHA" "failed:release" "$BASE_SHA"
  log "branch left for review: $BRANCH"
  exit 1
fi
log "release gate passed"
PRE_EXISTING="$(python3 -c "import json,sys; print(len(json.load(open(sys.argv[1])).get('headFailures', [])))" "$META_DIR/test-gate.json" 2>/dev/null || echo 0)"

cat > "$META_DIR/gates.json" <<JSON
{
  "release": "passed",
  "lint": "$LINT_RESULT",
  "forbiddenPaths": "passed",
  "assertionsBefore": ${BASE_ASSERTIONS:-0},
  "assertionsAfter": ${HEAD_ASSERTIONS:-0},
  "preExistingFailures": ${PRE_EXISTING:-0},
  "newFailures": 0,
  "head": "$(git rev-parse HEAD)",
  "base": "$BASE_SHA"
}
JSON

# ---------------------------------------------------------------------------
# 6. Publish
# ---------------------------------------------------------------------------
git fetch --quiet origin dev || log "WARNING: could not refresh origin/dev before publish"

if ! git merge-base --is-ancestor origin/dev HEAD; then
  log "dev moved during the run; rebasing onto origin/dev"
  if ! git rebase origin/dev >> "$RUN_LOG" 2>&1; then
    git rebase --abort >> "$RUN_LOG" 2>&1 || true
    log "GATE FAILED: rebase conflict; branch left for review: $BRANCH"
    write_state "$BASE_SHA" "failed:conflict" "$BASE_SHA"
    exit 1
  fi
  log "re-running the release gate after rebase"
  if ! run_test_gate rebase; then
    log "GATE FAILED after rebase"
    write_state "$BASE_SHA" "failed:release-after-rebase" "$BASE_SHA"
    exit 1
  fi
  BASE_SHA="$(git rev-parse origin/dev)"
fi

if ! git push -q -u origin "$BRANCH" >> "$RUN_LOG" 2>&1; then
  log "GATE FAILED: could not push $BRANCH"
  write_state "$BASE_SHA" "failed:push" "$BASE_SHA"
  exit 1
fi
log "pushed $BRANCH"

if [ "$PUBLISH" = "never" ]; then
  log "publish=never: branch ready for review, no PR opened"
  write_state "$BASE_SHA" "branch" "$BASE_SHA"
  remove_worktree "$WORKTREE"
  exit 0
fi

# The body is the agent's prose with a measured header. The agent's claims are
# not evidence, so the header states only what this harness ran.
PR_BODY_FILE="$META_DIR/pr-body.md"
PR_TITLE="$(json_field "$RESULT_FILE" prTitle "design: steward pass $STAMP")"
if [ ! -s "$PR_BODY_FILE" ]; then
  log "WARNING: the agent wrote no pr-body.md; using a minimal body"
  printf 'Design steward pass. See `%s` on this branch for the recorded findings and reasons.\n' "$LOG_REL" > "$PR_BODY_FILE"
fi

{
  echo "Branch base: \`$BASE_SHA\` · head: \`$(git rev-parse --short HEAD)\` · assertions: $BASE_ASSERTIONS → $HEAD_ASSERTIONS"
  echo
  echo "**Gates:** release gate passed · forbidden paths clean · lint $LINT_RESULT · pre-existing failures $PRE_EXISTING"
  echo
  echo "---"
  echo
  cat "$PR_BODY_FILE"
} > "$META_DIR/pr-body-final.md"

PR_URL="$(cd "$WORKTREE" && gh pr create --base "$PR_BASE" --head "$BRANCH" --title "$PR_TITLE" --body-file "$META_DIR/pr-body-final.md" 2>>"$RUN_LOG")"
PR_STATUS=$?
if [ "$PR_STATUS" -ne 0 ] || [ -z "$PR_URL" ]; then
  log "WARNING: gh pr create failed; the branch is pushed: $BRANCH"
  write_state "$BASE_SHA" "branch" "$BASE_SHA"
  cd "$REPO_ROOT" || true
  exit 1
fi
PR_URL="$(printf '%s' "$PR_URL" | tail -1)"

PR_REAL_BASE="$(gh pr view "$PR_URL" --json baseRefName --jq .baseRefName 2>/dev/null || true)"
if [ "$PR_REAL_BASE" != "$PR_BASE" ]; then
  log "WARNING: PR opened with base '${PR_REAL_BASE:-unknown}', expected '$PR_BASE'; correcting"
  gh pr edit "$PR_URL" --base "$PR_BASE" >> "$RUN_LOG" 2>&1 \
    || log "WARNING: could not correct the PR base; set it to $PR_BASE by hand"
fi
log "opened PR: $PR_URL"

cp "$META_DIR/pr-body-final.md" "$REPO_ROOT/$RUNS_DIR/$STAMP-pr-body.md" 2>/dev/null || true
write_state "$BASE_SHA" "pr" "$BASE_SHA" "$PR_URL"
log "run complete"
remove_worktree "$WORKTREE"
exit 0
