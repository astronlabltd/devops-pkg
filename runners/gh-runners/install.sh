#!/usr/bin/env bash
# Build the job image and start one supervisor per org. Safe to re-run.
set -euo pipefail
dir="$(cd "$(dirname "$0")" && pwd)"
source "$dir/config.env"
# Optional arguments limit the Linux install to those orgs.
(( $# )) && ORGS="$*"
if [[ $(uname -s) == Darwin ]]; then
  # macOS allows two running VMs, so at most two orgs on one Mac.
  (( $(wc -w <<<"$MAC_ORGS") <= 2 )) || { echo "At most 2 orgs on a Mac" >&2; exit 1; }
  tart list -q | grep -qx "$MAC_GOLDEN" || "$dir/mac/build-image.sh"
  for org in $MAC_ORGS; do
    security find-generic-password -s gh-runners -a "$org" >/dev/null ||
      { echo "No token. Run: security add-generic-password -s gh-runners -a $org -w" >&2; exit 1; }
    plist="$HOME/Library/LaunchAgents/com.astronlab.gh-runner.$org.plist"
    cat >"$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.astronlab.gh-runner.$org</string>
<key>ProgramArguments</key><array><string>$dir/runner.sh</string><string>$org</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>$HOME/Library/Logs/gh-runner-$org.log</string>
<key>StandardErrorPath</key><string>$HOME/Library/Logs/gh-runner-$org.log</string>
</dict></plist>
PLIST
    launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
  done
else
  # A supervisor container instead of a systemd unit: needs only Docker access,
  # and Docker brings it back after a reboot.
  docker build -t "gh-runner:$RUNNER_VERSION" --build-arg RUNNER_VERSION="$RUNNER_VERSION" \
    --build-arg RUNNER_SHA="$RUNNER_SHA_LINUX_X64" -f "$dir/linux/Dockerfile" "$dir/linux"
  docker build -t gh-runner-supervisor -f "$dir/linux/Dockerfile.supervisor" "$dir/linux"
  for org in $ORGS; do
    if [[ -s $HOME/.config/gh-runners/$org.token ]]; then
      # stop, not kill, so the supervisor removes its own job container first.
      docker stop "gh-supervisor-$org" >/dev/null 2>&1 || true
      docker rm "gh-supervisor-$org" >/dev/null 2>&1 || true
      docker run -d --name "gh-supervisor-$org" --restart unless-stopped --init \
        --hostname "$(uname -n)" -e TOKEN_DIR=/tokens \
        -v /var/run/docker.sock:/var/run/docker.sock -v "$dir:/app:ro" \
        -v "$HOME/.config/gh-runners:/tokens:ro" \
        gh-runner-supervisor bash /app/runner.sh "$org"
    else
      echo "Images ready; add ~/.config/gh-runners/$org.token (mode 600) and re-run."
    fi
  done
fi
