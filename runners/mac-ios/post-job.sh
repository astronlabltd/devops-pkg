#!/bin/bash
# Runs as ghci after every job, pass or fail. Paths are written out in full on purpose.
set -u
[ "$(id -un)" = ghci ] || { echo "post-job.sh must run as ghci" >&2; exit 1; }
security delete-keychain fastlane_tmp_keychain 2>/dev/null || true
xcrun simctl shutdown all 2>/dev/null || true
xcrun simctl delete all 2>/dev/null || true
# Remove checked-out repos but keep the runner's own action cache.
find /Users/ghci/actions-runner/_work -mindepth 1 -maxdepth 1 \
  ! -name _actions ! -name _tool -exec rm -rf {} +
# Cap each cache at 2 GB; over the cap it is rebuilt on the next job.
for dir in /Users/ghci/Library/Caches/CocoaPods /Users/ghci/.pub-cache /Users/ghci/.npm; do
  [ -d "$dir" ] || continue
  size_gb=$(du -sg "$dir" | awk '{print $1}')
  if [ "$size_gb" -gt 2 ]; then rm -rf "$dir"; fi
done
rm -rf /Users/ghci/Library/Developer/Xcode/DerivedData /Users/ghci/Library/Developer/Xcode/Archives
cp /usr/local/share/ghci-skel/.zshrc /usr/local/share/ghci-skel/.zprofile /Users/ghci/
exit 0
