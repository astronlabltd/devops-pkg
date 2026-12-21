# Self-hosted GitHub runners (label `app-factory`)

One fresh runner per job: a Docker container on Linux (`xoxo.host`), a Tart VM clone on macOS.
Any private repo in a served org can use `runs-on: [self-hosted, app-factory]`.
GitHub gives each job to whichever matching runner is idle.

## Token (per org)
GitHub > Settings > Developer settings > Fine-grained tokens: resource owner = the org,
organization permission **Self-hosted runners: read and write**, nothing else.

- Linux: `~/.config/gh-runners/<org>.token`, mode 600
- Mac: `security add-generic-password -s gh-runners -a <org> -w`

## Fresh xoxo
1. Install NixOS with a sudo user `xoxo`, enable `services.openssh`, set up SSH from the Mac.
2. `./bootstrap.sh` (applies `linux/xoxo.nix`, starts the runners).
3. For each org: copy its token from Bitwarden (`Browser Auth - API Key - github - omar391-<org>-runners`),
   run `./save-token.sh <org>`, then `./bootstrap.sh` again.

## Install
Set `ORGS` (Linux) and `MAC_ORGS` in `config.env`, copy this folder to the machine, run `./install.sh`.
Test the supervisor with `./test.sh`.

## Limits
- Keep org runner groups closed to public repositories (the default).
- Each job's container or VM is deleted with its files. Linux caches (SDK, Gradle, pub) persist
  per org and are emptied after a job once they pass `CACHE_MAX_GB`.
- Each org keeps its own idle runner: two orgs can run jobs at once, up to `JOB_MEMORY` each.
- Mac: not yet built or tested. Needs `brew install openai/tools/tart`, about 60 GB free.

## Wake xoxo

`./wake.sh` sends a Wake-on-LAN packet (same LAN only). Needs `networking.interfaces.eno1.wakeOnLan.enable = true` on xoxo and, to wake from power-off, the BIOS setting.

## Native iOS runner (no VM)
See `../mac-ios/`. The Tart VM path (`mac/`, `MAC_ORGS`) was never built and is not carried over.
