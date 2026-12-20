# Lean iOS runner for a Mac

`bootstrap.sh` rebuilds a self-hosted GitHub Actions runner for iOS builds on a fresh Apple-silicon Mac. It is idempotent: re-running it skips what is already in place.

```sh
./bootstrap.sh --org <org>
```

Run it as the admin user, not with `sudo`. Options: `--name` (default `mac-ios`), `--labels` (default `self-hosted,ios-mac`, no default labels), `--ci-user` (default `ghci`), `--admin-user` (default: you), `--runner-version`, `--sha256`, `--token`. Environment variables `ORG`, `RUNNER_NAME`, `LABELS`, `CI_USER`, `ADMIN_USER`, `RUNNER_VERSION`, `RUNNER_SHA256` and `RUNNER_TOKEN` work too.

A fresh run needs **one admin password** (the single `sudo` for the root phase) and **one GitHub approval** (a device code, only if `gh` lacks the `admin:org` scope). The registration token is taken from `--token`, `RUNNER_TOKEN` or `gh api` at run time, passed to the root phase over stdin and never written to disk. `config.sh` takes it as an argument, so it is visible in `ps` for a moment. Once the runner is registered the script needs no token.

## What it installs

- A standard CI user (default `ghci`) with a throwaway random password.
- `/usr/local/libexec/<user>/pre-job.sh`: refuses a job when under 6 GB is free.
- `/usr/local/libexec/<user>/post-job.sh`: after every job deletes checkouts, simulators, DerivedData and Archives, removes the temporary fastlane keychain, and wipes the CocoaPods, pub and npm caches if one exceeds 2 GB.
- Skel profile (`skel/`): Homebrew, `GEM_HOME` and Flutter on `PATH` for the CI user.
- Five wrappers in `/usr/local/libexec/<user>-admin/` (`runner-start`, `-restart`, `-stop`, `-status`, `-maintenance`) and a validated `/etc/sudoers.d/<user>-runner` letting the admin run only those, without a password.
- A shallow Flutter clone (`stable`, `--depth 1`) with iOS only.
- The runner, downloaded from the official release and checked against a pinned SHA-256, registered with `--no-default-labels`, plus the two hook lines in its `.env`.
- A LaunchDaemon (`com.<org>.<user>-runner`) that keeps the runner running as the CI user.

Prerequisites: Xcode, Homebrew in `/opt/homebrew`, `git`, `curl`, and `gh` (unless you pass a token).

`ios.yml` is a workflow template for app repos. It picks the Mac when an `ios-mac` runner is idle and falls back to a hosted macOS runner otherwise.

## Disk use

About 2.1 GB: Flutter (about 1.9 GB) and the runner (about 0.3 GB). Each of the three caches is capped at 2 GB and cleared after a job when over the cap, so the ceiling is about 8 GB plus one build's working files.

## Daily operation

```sh
sudo /usr/local/libexec/ghci-admin/runner-status
```

Likewise `runner-start`, `runner-stop` and `runner-restart` (no arguments, no password). `runner-maintenance` reinstalls hooks and skel from the copy kept in `<user>-admin/src`.

## Known gaps against the original machine

- The original sudoers file was not readable without root. The rule is rebuilt from `sudo -l` output: the admin may run the five wrappers, with an empty argument list, as root without a password.
- The CI user was created earlier by hand. `sysadminctl -addUser` is used here and was not tested; on some macOS versions it may need a Secure Token admin credential.
- The LaunchDaemon label is derived from `--org` and `--ci-user`, so it differs from the original machine's.
- Hooks name the CI user in full paths; `bootstrap.sh` rewrites `ghci` to your `--ci-user` on install.
- Ruby, gems and signing assets are not installed; builds bring their own via the skel profile and the app repo.
