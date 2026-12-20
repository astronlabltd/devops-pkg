#!/bin/bash
# Idempotent setup of a lean iOS GitHub Actions runner on a fresh Mac.
# Run as the admin user (not with sudo): ./bootstrap.sh --org <org>
# It fetches a registration token with gh (one GitHub approval if admin:org is
# missing), then asks for the admin password once to run the root phase.
set -euo pipefail

ORG="${ORG:-}"
RUNNER_NAME="${RUNNER_NAME:-mac-ios}"
LABELS="${LABELS:-self-hosted,ios-mac}"
CI_USER="${CI_USER:-ghci}"
ADMIN_USER="${ADMIN_USER:-}"
RUNNER_VERSION="${RUNNER_VERSION:-2.339.0}"
RUNNER_SHA256="${RUNNER_SHA256:-}"
TOKEN="${RUNNER_TOKEN:-}"
PHASE=user

usage() {
  cat <<'U'
Usage: bootstrap.sh --org ORG [--name NAME] [--labels CSV] [--ci-user USER]
                    [--admin-user USER] [--runner-version V] [--sha256 HEX]
                    [--token TOKEN] [--maintenance]
Token: --token, RUNNER_TOKEN, or fetched with gh at run time. It is never
written to disk. Not needed when the runner is already registered.
U
}

while [ $# -gt 0 ]; do
  case "$1" in
    --org) ORG="$2"; shift 2 ;;
    --name) RUNNER_NAME="$2"; shift 2 ;;
    --labels) LABELS="$2"; shift 2 ;;
    --ci-user) CI_USER="$2"; shift 2 ;;
    --admin-user) ADMIN_USER="$2"; shift 2 ;;
    --runner-version) RUNNER_VERSION="$2"; shift 2 ;;
    --sha256) RUNNER_SHA256="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --maintenance) PHASE=maintenance; shift ;;
    --root-phase) PHASE=root; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CI_HOME="/Users/$CI_USER"
RUNNER_DIR="$CI_HOME/actions-runner"
HOOK_DIR="/usr/local/libexec/$CI_USER"
ADMIN_DIR="/usr/local/libexec/$CI_USER-admin"
SKEL_DIR="/usr/local/share/$CI_USER-skel"
LABEL="com.${ORG:-runner}.$CI_USER-runner"
PLIST="/Library/LaunchDaemons/$LABEL.plist"
SUDOERS="/etc/sudoers.d/$CI_USER-runner"

die() { echo "error: $*" >&2; exit 1; }
[[ "$CI_USER" =~ ^[a-z][a-z0-9_]*$ ]] || die "invalid --ci-user"
[[ "$RUNNER_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "invalid --runner-version"

# Hooks and skel name the CI user in full paths; rewrite them for other users.
install_files() {
  install -d -o root -g wheel -m 755 "$HOOK_DIR" "$SKEL_DIR"
  local f
  for f in pre-job.sh post-job.sh; do
    sed "s/ghci/$CI_USER/g" "$HERE/$f" > "$HOOK_DIR/$f"
    chown root:wheel "$HOOK_DIR/$f"; chmod 755 "$HOOK_DIR/$f"
  done
  install -o root -g wheel -m 644 "$HERE/skel/zshrc" "$SKEL_DIR/.zshrc"
  install -o root -g wheel -m 644 "$HERE/skel/zprofile" "$SKEL_DIR/.zprofile"
  install -o "$CI_USER" -g staff -m 644 "$HERE/skel/zshrc" "$CI_HOME/.zshrc"
  install -o "$CI_USER" -g staff -m 644 "$HERE/skel/zprofile" "$CI_HOME/.zprofile"
  # Keep a copy of this folder so the maintenance wrapper can re-run it.
  install -d -o root -g wheel -m 755 "$ADMIN_DIR/src/skel"
  install -o root -g wheel -m 755 "$HERE/bootstrap.sh" "$HERE/pre-job.sh" "$HERE/post-job.sh" "$ADMIN_DIR/src/"
  install -o root -g wheel -m 644 "$HERE/skel/zshrc" "$HERE/skel/zprofile" "$ADMIN_DIR/src/skel/"
  if ! xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1; then xcodebuild -runFirstLaunch; fi
}

# ---------------------------------------------------------------- user phase
if [ "$PHASE" = user ]; then
  [ "$(id -u)" -ne 0 ] || die "run as the admin user, not root; it asks for sudo once"
  [ -n "$ORG" ] || { usage >&2; die "--org is required"; }
  [ -n "$ADMIN_USER" ] || ADMIN_USER="$(id -un)"
  for t in curl git xcodebuild; do command -v "$t" >/dev/null || die "missing $t"; done
  [ -x /opt/homebrew/bin/brew ] || echo "warning: Homebrew not at /opt/homebrew; the skel profile expects it" >&2
  need_token=0
  [ -f "$RUNNER_DIR/.runner" ] || need_token=1
  if [ "$need_token" = 1 ] && [ -z "$TOKEN" ]; then
    command -v gh >/dev/null || die "install gh, or pass --token / RUNNER_TOKEN"
    api() { gh api -X POST "orgs/$ORG/actions/runners/registration-token" --jq .token; }
    TOKEN="$(api 2>/dev/null || true)"
    if [ -z "$TOKEN" ]; then
      echo "Approve the GitHub device code to add the admin:org scope."
      gh auth refresh -h github.com -s admin:org
      TOKEN="$(api)" || die "could not fetch a registration token"
    fi
  fi
  args=(--root-phase --org "$ORG" --name "$RUNNER_NAME" --labels "$LABELS" --ci-user "$CI_USER"
        --admin-user "$ADMIN_USER" --runner-version "$RUNNER_VERSION")
  [ -z "$RUNNER_SHA256" ] || args+=(--sha256 "$RUNNER_SHA256")
  # The token goes through stdin, not argv or the environment of sudo.
  printf '%s\n' "$TOKEN" | sudo /bin/bash "$HERE/bootstrap.sh" "${args[@]}"
  echo "Done. Check: https://github.com/organizations/$ORG/settings/actions/runners"
  exit 0
fi

# -------------------------------------------------------------- root phases
[ "$(id -u)" -eq 0 ] || die "root phase needs root"
id "$CI_USER" >/dev/null 2>&1 || die "CI user $CI_USER does not exist (run the full bootstrap)"

if [ "$PHASE" = maintenance ]; then install_files; exit 0; fi

[ -n "$ADMIN_USER" ] || die "--admin-user required"
IFS= read -r TOKEN || true
cd /

# 1. CI user (standard account, random password nobody keeps).
if ! id "$CI_USER" >/dev/null 2>&1; then
  sysadminctl -addUser "$CI_USER" -fullName "CI runner" -password "$(openssl rand -base64 24)" >/dev/null 2>&1
fi
install -d -o "$CI_USER" -g staff -m 755 "$CI_HOME" "$RUNNER_DIR"

# 2. Hooks, skel, first-launch.
install_files

# 3. Admin wrappers (the only things the admin may run as root without a password).
install -d -o root -g wheel -m 755 "$ADMIN_DIR"
wrapper() { # name, body line
  printf '#!/bin/bash\nset -eu\nexport PATH=/usr/bin:/bin:/usr/sbin:/sbin\n%s\n' "$2" > "$ADMIN_DIR/runner-$1"
  chown root:wheel "$ADMIN_DIR/runner-$1"; chmod 755 "$ADMIN_DIR/runner-$1"
}
loaded="launchctl print system/$LABEL >/dev/null 2>&1 || launchctl bootstrap system $PLIST"
wrapper start "$loaded
launchctl kickstart system/$LABEL"
wrapper restart "$loaded
launchctl kickstart -k system/$LABEL"
wrapper stop "launchctl bootout system/$LABEL"
wrapper status "launchctl print system/$LABEL | head -20; tail -n 50 $CI_HOME/runner.log"
wrapper maintenance "bash $ADMIN_DIR/src/bootstrap.sh --maintenance --org $ORG --ci-user $CI_USER"

# 4. Sudoers rule, validated before it is installed.
tmp="$(mktemp)"
{
  printf '%s ALL=(root) NOPASSWD:' "$ADMIN_USER"
  sep=' '
  for n in start restart stop status maintenance; do
    printf '%s%s/runner-%s ""' "$sep" "$ADMIN_DIR" "$n"; sep=', '
  done
  printf '\n'
} > "$tmp"
visudo -cf "$tmp" >/dev/null || { rm -f "$tmp"; die "generated sudoers rule is invalid"; }
install -o root -g wheel -m 440 "$tmp" "$SUDOERS"; rm -f "$tmp"

# 5. Shallow Flutter, iOS only.
sudo -u "$CI_USER" -H bash -c '
  set -euo pipefail
  cd "$HOME"
  [ -d flutter ] || git clone --depth 1 -b stable https://github.com/flutter/flutter.git flutter
  export PATH="$HOME/flutter/bin:$PATH"
  flutter config --no-analytics --no-enable-android --no-enable-web --no-enable-linux-desktop \
    --no-enable-macos-desktop --no-enable-windows-desktop
  flutter precache --ios --no-android --no-web --no-linux --no-macos --no-windows --no-fuchsia
  flutter --version
'

# 6. Runner download with checksum, then register.
if [ ! -x "$RUNNER_DIR/config.sh" ]; then
  case "$(uname -m)" in
    arm64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) die "unsupported CPU $(uname -m)" ;;
  esac
  if [ -z "$RUNNER_SHA256" ]; then
    case "$RUNNER_VERSION-$arch" in
      2.339.0-arm64) RUNNER_SHA256=663c02b9a236af59c56083952e19e0e8a92db6118f6dd6bb57f65bb40085d1a0 ;;
      2.339.0-x64) RUNNER_SHA256=c71fdd3b8544d96690619995332493c75e106f84784adbe215afc1e347e46763 ;;
      *) die "no pinned checksum for $RUNNER_VERSION-$arch; pass --sha256 from the release notes" ;;
    esac
  fi
  work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
  tgz="actions-runner-osx-$arch-$RUNNER_VERSION.tar.gz"
  curl -fsSL -o "$work/$tgz" "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/$tgz"
  echo "$RUNNER_SHA256  $work/$tgz" | shasum -a 256 -c - >/dev/null || die "runner checksum mismatch"
  tar xzf "$work/$tgz" -C "$RUNNER_DIR"
  chown -R "$CI_USER":staff "$RUNNER_DIR"
fi

if [ ! -f "$RUNNER_DIR/.runner" ]; then
  [ -n "$TOKEN" ] || die "no registration token"
  # config.sh only takes the token as an argument, so it is briefly visible in ps.
  sudo -u "$CI_USER" -H bash -c 'cd "$HOME/actions-runner" && ./config.sh --unattended --replace \
    --url "https://github.com/$1" --token "$2" --name "$3" --labels "$4" --no-default-labels --work _work' \
    _ "$ORG" "$TOKEN" "$RUNNER_NAME" "$LABELS"
fi
for line in "ACTIONS_RUNNER_HOOK_JOB_STARTED=$HOOK_DIR/pre-job.sh" "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=$HOOK_DIR/post-job.sh"; do
  grep -qxF "$line" "$RUNNER_DIR/.env" 2>/dev/null || printf '%s\n' "$line" >> "$RUNNER_DIR/.env"
done
chown "$CI_USER":staff "$RUNNER_DIR/.env"

# 7. LaunchDaemon.
new="$(mktemp)"
cat > "$new" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>UserName</key><string>$CI_USER</string>
<key>WorkingDirectory</key><string>$RUNNER_DIR</string>
<key>ProgramArguments</key><array><string>$RUNNER_DIR/run.sh</string></array>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>$CI_HOME</string><key>PATH</key><string>$CI_HOME/flutter/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>$CI_HOME/runner.log</string><key>StandardErrorPath</key><string>$CI_HOME/runner.log</string>
</dict></plist>
PL
changed=1
cmp -s "$new" "$PLIST" 2>/dev/null && changed=0
if [ "$changed" = 1 ]; then
  launchctl bootout "system/$LABEL" 2>/dev/null || true
  install -o root -g wheel -m 644 "$new" "$PLIST"
fi
rm -f "$new"
launchctl print "system/$LABEL" >/dev/null 2>&1 || launchctl bootstrap system "$PLIST"
echo "Runner $RUNNER_NAME installed for $ORG."
