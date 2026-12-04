#!/usr/bin/env bash
# Shared harness for the scheduled stewards (refactor, design).
#
# These functions are the rules that must never drift between stewards: they
# decide whether the job can reach the network, whether its base branch is
# sound, what work is already open, and whether a branch is safe to publish.
# Each steward keeps its own policy — what to change, how to verify it, what the
# prompt says — in its own run.sh. Nothing in this file decides what work to do.
#
# Contract with the sourcing script. It must set these before sourcing:
#   REPO_ROOT   absolute path to the checkout the job runs from
#   RUN_LOG     absolute path of this run's transcript
#   LOG_REL     repo-relative path of the steward's memory file
#   PR_BASE     the only branch a steward PR may target (`dev`)
#   SYNC_DEV    1: fast-forward dev to main when dev is behind
#   FORCE       1 when --force was passed
#
# And after the worktree exists:
#   WORKTREE    absolute path of the throwaway worktree
#   META_DIR    absolute path of the worktree's scratch directory
#   STATE_FILE  absolute path of the run-state JSON
#   BRANCH      the branch this run publishes
#
# `set -uo pipefail` is the caller's job; every function returns a status a
# caller can test.
# ---------------------------------------------------------------------------

log() {
  printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*" | tee -a "$RUN_LOG"
}

die() {
  log "ERROR: $*"
  exit 1
}

# ---------------------------------------------------------------------------
# Single-run lock. A stale lock from a killed run must not block the next one.
# ---------------------------------------------------------------------------
acquire_lock() {
  local lock_dir="$1"
  if [ -d "$lock_dir" ]; then
    local held
    held="$(cat "$lock_dir/pid" 2>/dev/null || echo 0)"
    if [ -n "$held" ] && kill -0 "$held" 2>/dev/null; then
      log "another run holds the lock (pid $held); exiting"
      exit 0
    fi
    log "removing stale lock (pid ${held:-unknown})"
    rm -rf "$lock_dir"
  fi
  mkdir -p "$lock_dir"
  echo "$$" > "$lock_dir/pid"
}

release_lock() {
  rm -rf "$1"
}

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
json_field() {
  # json_field <file> <field> [default]
  python3 - "$1" "$2" "${3:-}" <<'PY'
import json, sys
path, field, default = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path) as handle:
        value = json.load(handle).get(field, default)
    print("" if value is None else value)
except Exception:
    print(default)
PY
}

hours_since() {
  python3 - "$1" <<'PY'
import sys, time
try:
    then = float(sys.argv[1])
except ValueError:
    print("999")
    raise SystemExit
print(f"{max(0.0, (time.time() - then) / 3600):.1f}")
PY
}

run_with_timeout() {
  # run_with_timeout <seconds> <label> <command...>
  local seconds="$1" label="$2"
  shift 2
  "$@" &
  local pid=$!
  (
    sleep "$seconds"
    if kill -0 "$pid" 2>/dev/null; then
      echo "[watchdog] $label exceeded ${seconds}s; terminating" >&2
      kill -TERM "$pid" 2>/dev/null
      sleep 60
      kill -KILL "$pid" 2>/dev/null
    fi
  ) &
  local watchdog=$!
  wait "$pid"
  local status=$?
  kill "$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null
  return "$status"
}

remove_worktree() {
  local wt="$1"
  # `git worktree remove` refuses to remove the worktree it is run from.
  cd "$REPO_ROOT" || return 1
  git worktree remove --force "$wt" >> "$RUN_LOG" 2>&1 || rm -rf "$wt"
  git worktree prune >> "$RUN_LOG" 2>&1 || true
}

cleanup_stale_worktrees() {
  # BSD find has no -maxdepth, so age comes from stat. Worktrees older than 14
  # days are debris from a failed run and are safe to drop.
  local prefix="$1"
  git worktree list --porcelain 2>/dev/null \
    | awk '/^worktree /{print $2}' \
    | grep "/.worktrees/$prefix" \
    | while read -r path; do
        [ -d "$path" ] || continue
        AGE_DAYS=$(python3 -c "import os,sys,time; print(int((time.time()-os.stat(sys.argv[1]).st_mtime)/86400))" "$path" 2>/dev/null || echo 0)
        if [ "${AGE_DAYS:-0}" -gt 14 ]; then
          log "removing stale worktree $path"
          remove_worktree "$path"
        fi
      done
  cd "$REPO_ROOT" || true
}

write_state() {
  # write_state <last-dev-sha> <outcome> <base-sha> [pr-url]
  # STATE_FILE and BRANCH come from the calling steward.
  local sha="$1" outcome="$2" base="$3" pr_url="${4:-}"
  cat > "$STATE_FILE" <<JSON
{
  "lastDevSha": "$sha",
  "lastRunAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "lastBranch": "$BRANCH",
  "lastOutcome": "$outcome",
  "lastBase": "$base",
  "lastPrUrl": "$pr_url"
}
JSON
}

count_assertions() {
  {
    git grep -o -E 'expect\(|assert[.(]' "$1" -- 'test' 'src' 2>/dev/null
  } | wc -l | tr -d ' '
}

run_test_gate() {
  # The repo's release gate is `next build && vitest run`. We split it so the
  # test result is machine-readable, then compare failures with the baseline
  # recorded on the untouched worktree. Pre-existing failures are allowed; new
  # failures fail the gate.
  local label="${1:-release}"
  log "building: bun run build"
  run_with_timeout 3600 "$label-build" bun run build >> "$RUN_LOG" 2>&1 || return 1

  log "running the full vitest suite with a JSON report"
  run_with_timeout 5400 "$label-tests" bunx vitest run \
    --reporter=json --outputFile="$META_DIR/head-tests.json" \
    >> "$RUN_LOG" 2>&1 || true

  local gate_output gate_status
  gate_output="$(python3 "$REPO_ROOT/scripts/refactor/compare-tests.py" \
    --baseline "$META_DIR/baseline-tests.json" \
    --head "$META_DIR/head-tests.json" \
    --summary "$META_DIR/test-gate.json" 2>&1)"
  gate_status=$?
  printf '%s\n' "$gate_output" | tee -a "$RUN_LOG"
  return "$gate_status"
}

# ---------------------------------------------------------------------------
# Open work. One steward of a given kind at a time, so two runs cannot race on
# the same modules or the same interval.
# ---------------------------------------------------------------------------
open_steward_pr() {
  # open_steward_pr <head-prefix> <title-keyword>
  # Prints "<url> <headRefName> <baseRefName>" when a matching PR is open.
  local prefix="$1" keyword="$2"
  command -v gh >/dev/null 2>&1 || return 0
  gh pr list --state open --limit 50 --json headRefName,url,title,baseRefName 2>/dev/null \
    | python3 -c "$(cat <<'PY'
import json, sys

prefix, keyword = sys.argv[1], sys.argv[2].lower()
try:
    prs = json.load(sys.stdin)
except Exception:
    prs = []

for pr in prs:
    head = pr.get("headRefName") or ""
    title = (pr.get("title") or "").lower()
    if head.startswith(prefix) or keyword in title:
        print(pr.get("url", ""), head, pr.get("baseRefName") or "-")
        break
PY
)" "$prefix" "$keyword"
}

# ---------------------------------------------------------------------------
# dev must never be behind main.
#
# A run based on a stale dev rebuilds work that already landed on main. That is
# exactly what happened once: PR 101 failed its gate, was opened into main by
# hand, dev was never synced, and the next run (PR 106) rebuilt the same seam
# without seeing PR 101's log entry. This gate makes that impossible.
# ---------------------------------------------------------------------------
dev_contains_main() {
  git merge-base --is-ancestor origin/main origin/dev 2>/dev/null
}

sync_gate() {
  # A repo without a main branch has nothing to drift from.
  if ! git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
    log "no origin/main; skipping the dev/main sync check"
    return 0
  fi

  if dev_contains_main; then
    return 0
  fi

  log "GATE: origin/dev is behind origin/main"
  log "a run based on this dev would rebuild work that already landed on main"
  git log --format='  main has: %h %s' origin/dev..origin/main | head -20 | tee -a "$RUN_LOG"

  if [ "$SYNC_DEV" = "1" ] && git merge-base --is-ancestor origin/dev origin/main 2>/dev/null; then
    # dev is a strict ancestor of main, so this is a fast-forward: no commit
    # is rewritten and nothing can be lost.
    log "auto-sync: fast-forwarding dev to main"
    if git push origin "origin/main:refs/heads/$PR_BASE" >> "$RUN_LOG" 2>&1; then
      git fetch --quiet origin >/dev/null 2>&1 || true
      log "dev fast-forwarded to $(git rev-parse origin/dev)"
      return 0
    fi
    die "could not fast-forward dev to main; sync it by hand"
  fi

  if git merge-base --is-ancestor origin/dev origin/main 2>/dev/null; then
    sync_fix="sync dev first: git push origin origin/main:dev  (or enable auto-sync)"
  else
    sync_fix="dev and main have diverged; promote dev to main (or merge main into dev) before the next run"
  fi

  # A scheduled run stops. --force means a human is watching, so it warns and
  # continues; that human is now responsible for checking for duplicate work.
  if [ "$FORCE" -eq 1 ]; then
    log "WARNING: --force given with dev behind main; continuing anyway"
    log "WARNING: $sync_fix"
    return 0
  fi
  die "$sync_fix"
}

# ---------------------------------------------------------------------------
# Network diagnostics for the fetch gate.
#
# launchd runs a missed calendar fire the moment the machine wakes, which is
# often before Wi-Fi is associated. The observable symptom is a socket error on
# port 22, which reads like an auth or key problem. These three probes say which
# one it is, so a run log answers the question without a debugging session.
# ---------------------------------------------------------------------------
network_state() {
  local route_label dns_label tcp_label

  if route -n get default >/dev/null 2>&1; then
    route_label="gateway:up"
  else
    route_label="gateway:DOWN"
  fi

  if dscacheutil -q host -a name github.com 2>/dev/null | grep -q '^ip_address'; then
    dns_label="dns:ok"
  else
    dns_label="dns:FAIL"
  fi

  if command -v nc >/dev/null 2>&1; then
    # -G is the connect timeout in seconds (macOS). Without a bound the probe
    # could hang for the kernel's full TCP timeout and eat the retry budget.
    if nc -z -G 3 github.com 22 >/dev/null 2>&1; then
      tcp_label="tcp22:ok"
    else
      tcp_label="tcp22:FAIL"
    fi
  else
    tcp_label="tcp22:unknown"
  fi

  printf '%s %s %s' "$route_label" "$dns_label" "$tcp_label"
}

fetch_with_retry() {
  # fetch_with_retry <attempts> <delay-seconds> <git fetch args...>
  local attempts="$1" delay="$2"
  shift 2
  local attempt

  for attempt in $(seq 1 "$attempts"); do
    if git fetch --quiet --prune "$@" 2>>"$RUN_LOG"; then
      if [ "$attempt" -gt 1 ]; then
        log "git fetch succeeded on attempt $attempt/$attempts"
      fi
      return 0
    fi

    log "git fetch failed (attempt $attempt/$attempts); network: $(network_state)"
    if [ "$attempt" -lt "$attempts" ]; then
      log "retrying in ${delay}s"
      sleep "$delay"
    fi
  done

  log "git fetch failed after $attempts attempts; network: $(network_state)"
  return 1
}

# ---------------------------------------------------------------------------
# What is already in flight.
#
# A steward's memory is its LOG file, and that file travels on the branch. So an
# unmerged branch is invisible to the next run — correct while every branch
# reaches dev, wrong when one is abandoned after a failed gate (that is how
# PR 101's seam got rebuilt by PR 106). This report makes open work visible:
# open PRs, and steward branches whose commits are not in dev yet.
# ---------------------------------------------------------------------------
in_flight_report() {
  # in_flight_report <out-file> <branch-prefix>
  local out="$1" prefix="$2"
  local max_branches=6

  {
    echo "### Open pull requests"
    echo
    if command -v gh >/dev/null 2>&1; then
      gh pr list --state open --limit 50 \
        --json number,title,baseRefName,headRefName 2>/dev/null \
        | python3 -c "$(cat <<'PY'
import json, sys

try:
    prs = json.load(sys.stdin)
except Exception:
    prs = []

if not prs:
    print("No pull requests are open.")
for pr in prs:
    print(
        f"- #{pr.get('number')} into `{pr.get('baseRefName')}` "
        f"from `{pr.get('headRefName')}`: {pr.get('title')}"
    )
PY
)"
    else
      echo "gh is unavailable; the open PR list could not be read."
    fi
    echo
    echo "### Steward branches whose commits are not in dev"
    echo

    local found=0 ref sha subject entry
    while read -r ref; do
      [ -n "$ref" ] || continue
      [ "$found" -ge "$max_branches" ] && break
      sha="$(git rev-parse "$ref" 2>/dev/null)" || continue
      if git merge-base --is-ancestor "$sha" origin/dev 2>/dev/null; then
        continue
      fi
      found=$((found + 1))
      subject="$(git log -1 --format='%s' "$sha" 2>/dev/null)"
      echo "#### \`${ref#origin/}\` — $subject"
      echo
      echo "Commits not in dev:"
      git log --format='- %h %s' "origin/dev..$ref" 2>/dev/null | head -10
      echo
      entry="$(git show "$sha:$LOG_REL" 2>/dev/null \
        | awk '/^## /{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}')"
      if [ -n "$entry" ]; then
        echo "Its newest log entry, so you can see what it changed and why:"
        echo
        printf '%s\n' "$entry" | head -40
      else
        echo "It carries no \`$LOG_REL\` entry."
      fi
      echo
    done <<EOF
$(git for-each-ref --format='%(refname:short)' "refs/remotes/origin/$prefix*")
EOF

    if [ "$found" -eq 0 ]; then
      echo "None. Every steward branch has reached dev."
    fi
  } > "$out"
}
