#!/usr/bin/env bash
# Install (or remove) the auto-design LaunchAgent.
#
# The sibling of scripts/refactor/install-launchd.sh. launchd is used instead of
# cron because it is the supported scheduler on macOS: it survives sleep (a
# missed calendar fire runs once on wake), gives per-job logs, and needs no Full
# Disk Access grant for /usr/sbin/cron.
#
# The job fires once a week. The real "once a week" decision lives in
# scripts/design/run.sh: a weekly trigger plus an interval gate cannot drift the
# way a day-of-month expression does, and the diff gate means a week with no UI
# change costs one fetch and no tokens.
#
# It fires at 04:23, an hour after the refactor steward, so the two jobs never
# build or test at the same time.
#
# Usage:
#   scripts/design/install-launchd.sh            # install or update
#   scripts/design/install-launchd.sh --remove   # uninstall
#   scripts/design/install-launchd.sh --status   # show state
#
# Env:
#   DESIGN_LAUNCH_HOUR=4          local hour
#   DESIGN_LAUNCH_MINUTE=23       local minute
#   DESIGN_INTERVAL_HOURS=168     passed through to run.sh
#   DESIGN_SYNC_DEV=1             passed through to run.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LABEL="com.kynd.design"
DOMAIN="gui/$(id -u)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$REPO_ROOT/logs"
RUNNER="$REPO_ROOT/scripts/design/run.sh"
HOUR="${DESIGN_LAUNCH_HOUR:-4}"
MINUTE="${DESIGN_LAUNCH_MINUTE:-23}"
INTERVAL="${DESIGN_INTERVAL_HOURS:-168}"
SYNC_DEV="${DESIGN_SYNC_DEV:-1}"

status() {
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl print "$DOMAIN/$LABEL" | grep -E 'state =|program =|last exit code|runs =' || true
  else
    echo "not loaded in $DOMAIN"
  fi
}

if [ "${1:-}" = "--status" ]; then
  echo "plist: $PLIST"
  status
  exit 0
fi

if [ "${1:-}" = "--remove" ]; then
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  rm -f "$PLIST"
  echo "Removed $LABEL."
  exit 0
fi

chmod +x "$RUNNER"
mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>

  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-i</string>
    <string>-s</string>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>exec "$RUNNER"</string>
  </array>

  <key>WorkingDirectory</key>
  <string>$REPO_ROOT</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>DESIGN_INTERVAL_HOURS</key>
    <string>$INTERVAL</string>
    <key>DESIGN_SYNC_DEV</key>
    <string>$SYNC_DEV</string>
    <key>HOME</key>
    <string>$HOME</string>
  </dict>

  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>$HOUR</integer>
    <key>Minute</key>
    <integer>$MINUTE</integer>
  </dict>

  <key>RunAtLoad</key>
  <false/>

  <key>ProcessType</key>
  <string>Background</string>

  <key>ThrottleInterval</key>
  <integer>300</integer>

  <key>LowPriorityIO</key>
  <true/>

  <key>StandardOutPath</key>
  <string>$LOG_DIR/design-launchd.log</string>

  <key>StandardErrorPath</key>
  <string>$LOG_DIR/design-launchd.log</string>
</dict>
</plist>
PLIST

# Validate before loading; a malformed plist fails silently otherwise.
plutil -lint "$PLIST" >/dev/null

launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL" >/dev/null 2>&1 || true

echo "Installed $LABEL"
echo "  fires:    weekly on $(printf '%02d:%02d' "$HOUR" "$MINUTE") local time"
echo "  runs:     at most once per ${INTERVAL}h, and only when UI changed (gates in run.sh)"
echo "  publishes: a pull request into dev (DESIGN_PUBLISH=pr)"
echo "  plist:    $PLIST"
echo "  output:   $LOG_DIR/design-launchd.log and $REPO_ROOT/.design/runs/"
echo
status
echo
echo "Next steps:"
echo "  run now:  launchctl kickstart -k $DOMAIN/$LABEL"
echo "  or:       $RUNNER --force"
echo "  preview:  $RUNNER --dry-run --force"
echo "  stop:     $REPO_ROOT/scripts/design/install-launchd.sh --remove"
