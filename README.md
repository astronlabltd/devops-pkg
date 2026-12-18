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
    uses: astronlabltd/devops-pkg/.github/workflows/release.yml@HUB_SHA # v1
    with:
      artifact-name: ${{ needs.build.outputs.artifact-name }}
      digest: ${{ needs.build.outputs.digest }}
      environment: staging
```

### Production approval

The required `environment` input selects the deployment stage (`staging` or `production`). To require approval, create a GitHub environment in the caller repository, add required reviewers and pass its exact name as `deploy-environment`. For example, set both inputs in the release job's `with` mapping.

```yaml
      environment: production
      deploy-environment: production
```

GitHub environment reviewers require a public repository or a paid plan that supports required reviewers for private repositories. Check that the named environment has protection rules before relying on the gate. A new environment can have no rules. Omitting `deploy-environment` or setting it to `''` runs the job without a GitHub environment, even for production. Protect the caller workflow against changes that would bypass the gate.

Release runs share a concurrency group per caller repository and deployment stage. A new run leaves an active release running and can replace an older pending run.

## Artifact contract

Build takes `runner` as a JSON array string. It defaults to `["ubuntu-24.04"]`. Hosted choices are one Ubuntu (latest, 24.04, 22.04), macOS (latest, 15, 14) or Windows (latest, 2025, 2022) label. The only two self-hosted choices are `["self-hosted","app-factory"]` and `["self-hosted","ios-mac"]`. Provide Bash and Python 3.11+ as `python3`. Use isolated, disposable runners for untrusted code.

The `ci-script` input defaults to `scripts/ci.sh` and runs from the repository root. Put only public build outputs in `artifact-path` (default `dist`). Build packages regular files in sorted order with fixed tar metadata and rejects symlinks. It captures the repository's `.devops/deploy.json` after CI, overriding any copy in the output directory. If absent, build inserts `{"target":"none"}`. The `artifact-name` output identifies an upload containing `build.tar` and `build.tar.sha256`. The lowercase `digest` is SHA-256 of the tar bytes.

Release accepts `staging` or `production`. The [schema](schemas/deploy.schema.json) rejects extra properties. Only the following shapes are supported.

| Deploy JSON | Required file at artifact root | Result |
| --- | --- | --- |
| `{"target":"none"}` | None | Verify only |
| `{"target":"cloudflare-worker","name":"example"}` | `worker.mjs` | Deploy a self-contained ES module as `example-staging` or `example-production` |
| `{"target":"android-aab"}` | `app.aab` | Sign an unsigned bundle and upload `signed.aab` as `signed-<artifact-name>` |

Worker names use up to 51 lowercase letters, digits or hyphens and start with a letter or digit. Supply `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The hub generates the Wrangler config with compatibility date `2025-01-01`. It installs Wrangler 4.128.0 and its locked dependencies with `npm ci --ignore-scripts --prefix "$GITHUB_WORKSPACE/hub/deploy/wrangler"` and runs `wrangler deploy --no-bundle` with the selected `--env`. Caller npm files, build hooks and Wrangler configuration never enter this directory.

For Android supply `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Use a base64-encoded JKS or PKCS12 keystore that fits in a GitHub secret. The JDK JarSigner API signs with a fixed signature filename. Release reads entries back to verify them against the signing certificate, then runs `jarsigner -verify`. No Play Store publishing occurs.

## Security model

- Build output is fully caller-controlled, including the manifest, tar, checksum and reported digest. The digest check only detects changes in transit between upload and download. Protect changes to CI, the default branch, release tags and dispatch access. Review build code and use narrowly scoped credentials.
- Build declares only read access to contents and accepts no secrets. Never give build runners ambient credentials or place secrets in source, CI output or generated files. The hub cannot redact arbitrary files produced by caller code.
- Release repeats the event guard and requests Ubuntu 24.04. Its first step fails unless the runner reports `github-hosted`. It skips PRs and ordinary branch pushes. Dispatch is allowed on the selected ref.
- Release checks both the digest and checksum file before reading the tar. It rejects links, traversal and duplicate paths and copies only the selected payload to a fixed destination. The only checkout is the pinned hub, with credential persistence disabled. The verifier reads the schema from that checkout. Release never checks out the caller.
- Pass secrets explicitly in the calling release job. Target credentials are scoped to one step. Credential-bearing tool output is suppressed. The keystore is created under `RUNNER_TEMP` with mode 0600 and removed by a failing-on-error `always()` step before upload. No credential cache, summary or secret outputs are used. The hub stores no values. Release lint rejects `id-token`. When AgentSecret R-9 lands, review the OIDC trust policy and update lint before re-enabling `id-token: write` in the reusable workflow and the calling jobs that need it, including the template and self-test.

### Updating the hub pin

Reusable workflows run in the caller's repository context. The hub uses a separate `HUB_REF` in [release.yml](.github/workflows/release.yml) so the checkout of `astronlabltd/devops-pkg` always supplies the reviewed verifier, schema, signer and [Wrangler lockfile](deploy/wrangler/package-lock.json). Every caller needs read access to that hub commit through the checkout token, including for verify-only releases. A caller-scoped token may lack access to a separate private hub.

For a hub release, commit the reviewed tools, schema and dependency files first. Set `HUB_REF` to that commit's full lowercase SHA in the workflow commit. Pin callers to the workflow commit. Keep both commits reachable. Merge the branch, never squash it. Tag each `HUB_REF` commit as `tools-<sha7>` using the first seven characters of its SHA and publish the tag with the release.

The self-test reads `HUB_REF` from the release workflow and requires `git diff --exit-code "$HUB_REF" HEAD -- deploy schemas` to pass. Local tests run the same check when the pinned commit is available. Lint checks the pin format, repository, checkout options and install command offline.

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

Run `node --test` and `node scripts/hub-lint.mjs` (or `npm test` and `npm run lint`). Tests exercise the Python build steps, Bash release steps and Node verifier locally with stand-ins for external tools. No npm install or network is required. The policy checker accepts a strict two-space block YAML subset, including the shared release steps anchor. It checks each release script against the approved Bash commands. Use `actionlint` for general workflow syntax when available. The self-test calls local workflows with the fixture on pushes and PRs. The release guard still applies.

Next steps include AgentSecret R-9 workload status checks with `agentsecret request --workload --status-only`, R-11 static delivery, R-10 minted tokens and a separate D1 migration path. v1 never runs D1 migrations.
