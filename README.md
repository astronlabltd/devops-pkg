# devops-pkg hub v1

Reusable GitHub Actions workflows for callers under any owner. Build runs the caller's CI. Release takes the resulting tar and either verifies it, deploys a prebuilt Worker, or signs an Android App Bundle.

## Set up a caller

From a reviewed hub checkout, use Node 22 or newer. The CLI has no npm dependencies.

```sh
node scripts/devops.mjs new ../my-app --hub-sha "$(git rev-parse HEAD)"
node scripts/devops.mjs adopt ../existing --tier verify --hub-sha "$(git rev-parse HEAD)" --dry-run
node scripts/devops.mjs audit ../my-app ../existing --hub-sha "$(git rev-parse HEAD)" --json
```

Use a hub commit accessible to your GitHub runners. A plain `hub.lock` containing a lowercase 40-character commit SHA and an optional newline can supply the pin. An explicit `--hub-sha` wins, followed by the working directory lock and then the caller's lock.

| Tier | Files and behavior |
| --- | --- |
| `release` | Default for `new`. Calls both workflows, starts with `target: none` and staging. |
| `verify` | Calls build only. Creates the CI workflow and script without a deploy manifest. |
| `skip` | Records `skip` in `.devops/tier`. Leaves existing files alone and refuses to hide existing hub calls. |

`adopt` requires an explicit tier. Both commands preflight writes and skip identical files. `--dry-run` previews writes. `--force` replaces differing templates, including customized scripts and manifests. Review those files before using it. No command removes obsolete files.

Audit reports `dir`, `tier`, `sha` and `drift` for each caller. `ok` means the workflow matches the template, `stale` means the workflow or pin differs, `missing` indicates absent files and `broken` indicates invalid pins, inconsistent calls or a malformed configuration. Without a reference SHA audit compares against the caller's current pin. It allows custom CI script contents. Intentional changes to the generated workflow can show as stale.

### Caller workflow

Replace both `HUB_SHA` placeholders with the same full commit SHA. This example uses no deployment credentials. The [release template](templates/release.yml) includes the six optional named mappings. Keep only those needed for your target.

```yaml
name: CI
on: [push, pull_request, workflow_dispatch]
permissions:
  contents: read
jobs:
  build:
    uses: astronlabltd/devops-pkg/.github/workflows/build.yml@HUB_SHA # v1
  release:
    needs: build
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'push' &&
       (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) ||
        startsWith(github.ref, 'refs/tags/')))
    permissions:
      contents: read
      id-token: write
    uses: astronlabltd/devops-pkg/.github/workflows/release.yml@HUB_SHA # v1
    with:
      artifact-name: ${{ needs.build.outputs.artifact-name }}
      digest: ${{ needs.build.outputs.digest }}
      environment: staging
```

## Artifact contract

Build takes `runner` as a JSON array string. It defaults to `["ubuntu-24.04"]`. Hosted choices are one Ubuntu (latest, 24.04, 22.04), macOS (latest, 15, 14) or Windows (latest, 2025, 2022) label. The only two self-hosted choices are `["self-hosted","app-factory"]` and `["self-hosted","ios-mac"]`. Provide Bash and Python 3.11+ as `python3`. Use isolated, disposable runners for untrusted code.

The `ci-script` input defaults to `scripts/ci.sh` and runs from the repository root. Put only public build outputs in `artifact-path` (default `dist`). Build packages regular files in sorted order with fixed tar metadata and rejects symlinks. It captures the repository's `.devops/deploy.json` after CI, overriding any copy in the output directory. If absent, build inserts `{"target":"none"}`. The `artifact-name` output identifies an upload containing `build.tar` and `build.tar.sha256`. The lowercase `digest` is SHA-256 of the tar bytes.

Release accepts `staging` or `production`. The [schema](schemas/deploy.schema.json) rejects extra properties. Only the following shapes are supported.

| Deploy JSON | Required file at artifact root | Result |
| --- | --- | --- |
| `{"target":"none"}` | None | Verify only |
| `{"target":"cloudflare-worker","name":"example"}` | `worker.mjs` | Deploy a self-contained ES module as `example-staging` or `example-production` |
| `{"target":"android-aab"}` | `app.aab` | Sign an unsigned bundle and upload `signed.aab` as `signed-<artifact-name>` |

Worker names use up to 51 lowercase letters, digits or hyphens and start with a letter or digit. Supply `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The hub generates the Wrangler config with compatibility date `2025-01-01`. It installs Wrangler 4.128.0 with `--ignore-scripts` and runs `wrangler deploy --no-bundle` with the selected `--env`. Caller npm files, build hooks and Wrangler configuration never enter this directory.

For Android supply `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Use a base64-encoded JKS or PKCS12 keystore that fits in a GitHub secret. The JDK JarSigner API signs with a fixed signature filename. Release reads entries back to verify them against the signing certificate, then runs `jarsigner -verify`. No Play Store publishing occurs.

## Security model

- Callers control their workflows, artifact contents and credentials. Protect changes to CI, the default branch, release tags and dispatch access. A matching digest proves that the tar matches the build output. It cannot establish that the code is trustworthy. Review build code and use narrowly scoped credentials.
- Build declares only read access to contents and accepts no secrets. Never give build runners ambient credentials or place secrets in source, CI output or generated files. The hub cannot redact arbitrary files produced by caller code.
- Release repeats the event guard and runs on GitHub-hosted Ubuntu 24.04. It skips PRs and ordinary branch pushes. Dispatch is allowed on the selected ref. The environment input selects the deployment suffix. Configure caller controls separately if approval is needed.
- Release checks both the digest and checksum file before reading the tar. It rejects links, traversal and duplicate paths and copies only the selected payload to a fixed destination. It performs no checkout. The workflow embeds the hub schema to keep all release logic at the pinned revision. Update both schema copies together. Lint checks equality.
- Pass secrets explicitly in the calling release job. Target credentials are scoped to one step. Credential-bearing tool output is suppressed. The keystore is created under `RUNNER_TEMP` with mode 0600 and removed by a failing-on-error `always()` step before upload. No credential cache, summary or secret outputs are used. The hub stores no values. Release's `id-token: write` is reserved for AgentSecret and unused in v1.

## Provision caller secrets

Use an authenticated local `gh` and an authenticated `bws` or unlocked `bw`. Keep the JSON map limited to references. For example, map a Secrets Manager ID and a Password Manager item ID with a custom or login field.

```json
{
  "CLOUDFLARE_API_TOKEN": "bws:secret-id",
  "CLOUDFLARE_ACCOUNT_ID": "bw:item-id/account-id"
}
```

```sh
node scripts/devops.mjs secrets push owner/repo --map refs.json
```

This command updates the named repository secrets immediately, one at a time. It reads the requested JSON records in memory and feeds each value to `gh secret set` on stdin. Tool diagnostics are suppressed and failures identify only the destination name. Earlier updates remain if a later operation fails.

## Local checks and roadmap

Run `node --test` and `node scripts/hub-lint.mjs` (or `npm test` and `npm run lint`). Tests run the inline Python and Bash steps locally and fake external secret tools. No npm install or network is required. The policy checker supports the block YAML conventions used here and checks the approved release commands. Use `actionlint` for general workflow syntax when available. The self-test calls local workflows with the fixture on pushes and PRs. The release guard still applies.

Next steps include AgentSecret R-9 workload status checks with `agentsecret request --workload --status-only`, R-11 static delivery, R-10 minted tokens and a separate D1 migration path. v1 never runs D1 migrations.
