#!/usr/bin/env bash
# Set up a fresh NixOS host from this Mac. Needs ssh access and a sudo user "xoxo".
# Safe to re-run. sudo asks for the password on the host.
set -euo pipefail
host="${1:-xoxo.host}"
dir="$(cd "$(dirname "$0")" && pwd)"
tar -C "$dir" --exclude .git -cf - . | ssh "$host" 'mkdir -p ~/gh-runners && tar -xf - -C ~/gh-runners'
ssh -t "$host" 'sudo sh -ec "
  install -m644 /home/xoxo/gh-runners/linux/xoxo.nix /etc/nixos/gh-runners.nix
  cd /etc/nixos
  grep -q gh-runners.nix configuration.nix ||
    sed -i.pre-gh-runners \"s|^\( *\)\./hardware-configuration\.nix|&\n\1./gh-runners.nix|\" configuration.nix
  grep -q gh-runners.nix configuration.nix || { echo \"Add ./gh-runners.nix to imports by hand\" >&2; exit 1; }
  nixos-rebuild switch
"'
ssh "$host" '~/gh-runners/install.sh'
