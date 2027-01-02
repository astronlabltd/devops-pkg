# devops-pkg hub v1

Reusable GitHub Actions workflows for callers under any owner. Build runs the caller's CI. Release takes the resulting tar and either verifies it, deploys a prebuilt Worker, or signs an Android App Bundle. Play uploads that signed bundle to Google Play. Website publishes static files to a Cloudflare Worker.

## Reusable composite actions

The [general reusable CI actions](actions/README.md) provide checkout, digest checks, tool preparation, program execution, packing and artifact transfer steps.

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

Replace both `HUB_SHA` placeholders with the same full commit SHA. This example uses no deployment credentials. The [release template](templates/release.yml) includes the seven optional named mappings. Keep only those needed for your target.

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

Build takes `runner` as a JSON array string. It defaults to `["ubuntu-24.04"]`. Hosted choices are one Ubuntu (latest, 24.04, 22.04), macOS (latest, 15, 14) or Windows (latest, 2025, 2022) label. The only two self-hosted choices are `["self-hosted","app-factory"]` and `["self-hosted","ios-mac"]`. Any other value fails the job before it is scheduled. Provide Bash and Python 3.11+ as `python3`. Use isolated, disposable runners for untrusted code.

The `ci-script` input defaults to `scripts/ci.sh` and runs from the repository root. Put only public build outputs in `artifact-path` (default `dist`). Build packages regular files in sorted order with fixed tar metadata and rejects symlinks. It captures the repository's `.devops/deploy.json` after CI, overriding any copy in the output directory. If absent, build inserts `{"target":"none"}`. The `artifact-name` output identifies an upload containing `build.tar` and `build.tar.sha256`. The lowercase `digest` is SHA-256 of the tar bytes.

Build and signed artifacts expire after 3 days, because GitHub counts their storage against one shared allowance. Approve or re-run a release, or download a signed bundle, within that time; afterwards run the build again. Copy anything you need for longer elsewhere.

Callers that only run checks can set `upload-artifact: false`. Build still runs CI and packs the output, but stores nothing, so a full storage allowance cannot fail it. `artifact-name` is then empty and release rejects it. Leave the default `true` when a release or Play job follows; there a failed upload fails the build.

Release accepts `staging` or `production`. The [schema](schemas/deploy.schema.json) rejects extra properties. Only the following shapes are supported.

| Deploy JSON | Required file at artifact root | Result |
| --- | --- | --- |
| `{"target":"none"}` | None | Verify only |
| `{"target":"cloudflare-worker","name":"example"}` | `worker.mjs` | Deploy a self-contained ES module as `example-staging` or `example-production` |
| `{"target":"android-aab"}` | `app.aab` | Sign an unsigned bundle and upload `signed.aab` as `signed-<artifact-name>` |

Worker names use up to 51 lowercase letters, digits or hyphens and start with a letter or digit. Supply `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The hub generates the Wrangler config with default compatibility date `2025-01-01`. It installs Wrangler 4.176.0 and its locked dependencies with `npm ci --ignore-scripts --prefix "$GITHUB_WORKSPACE/hub/deploy/wrangler"` and runs `wrangler deploy --no-bundle` with the selected `--env`. Caller npm files, build hooks and Wrangler configuration never enter this directory.

For Android supply `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Use a base64-encoded JKS or PKCS12 keystore that fits in a GitHub secret. The JDK JarSigner API signs with a fixed signature filename. Release reads entries back to verify them against the signing certificate, then runs `jarsigner -verify`. Release publishes nothing; [play.yml](#publish-to-google-play) does that.

### Worker with D1

For app-factory, put the compiled `worker.mjs` and `db/migrations/*.sql` under the artifact root. Replace the sample database IDs and URLs in `.devops/deploy.json`. Both IDs are public configuration. The hub generates `wrangler.json` with only the selected stage and its bindings. It ignores the caller's `wrangler.toml`. Remove the old ID substitution and deploy command from caller CI.

```json
{
  "target": "cloudflare-worker",
  "name": "app-factory",
  "compatibility_date": "2026-12-11",
  "keep_vars": true,
  "triggers": { "crons": ["0 * * * *"] },
  "compatibility_flags": ["nodejs_compat"],
  "backup_bucket": "factory-backups",
  "d1": [
    {
      "binding": "DB",
      "database_name": "app-factory",
      "database_id": {
        "staging": "11111111-1111-4111-8111-111111111111",
        "production": "22222222-2222-4222-8222-222222222222"
      },
      "migrations_dir": "db/migrations"
    }
  ],
  "smoke": {
    "url": {
      "staging": "https://staging.example.com/health",
      "production": "https://example.com/health"
    },
    "expect_status": 200
  }
}
```

- Optional `keep_vars` is a boolean. Optional `triggers` accepts only `crons`, a nonempty list of distinct five-field UTC schedules. Use numeric fields with single spaces, wildcards, comma lists, ascending ranges and positive steps. Weekdays run from 1 (Sunday) to 7 (Saturday).
- Both `database_id` keys are required. Use JSON `null` until a stage is provisioned. Release refuses that stage before migration or deployment if any binding lacks its ID. A provisioned stage can still release.
- `compatibility_date`, `compatibility_flags`, and `smoke` are independently optional. Smoke uses one unauthenticated HTTPS GET after deployment, with a 30-second timeout and no redirect following. Use a public DNS name and a simple path without credentials, query or fragment. A mismatched status fails the release.
- Supply `d1` and `backup_bucket` together. Use distinct bindings and database names. Each artifact-relative directory must contain at least one flat SQL file, for example `0001_users.sql`. Use letters, digits, underscores, hyphens and dots in filenames, starting with a letter, digit or underscore. Keep the manifest within 4096 bytes.
- Provision the D1 databases and R2 bucket first. Restrict Cloudflare credentials to the intended resources. The migration step needs D1 list, Time Travel info, export and apply access plus R2 object write access. Map `BACKUP_ENCRYPTION_KEY` as a named release secret. Generate it from 32 random bytes encoded in standard padded base64. Retain the key securely for the lifetime of the backups, including after rotation.

The hub lists remote pending files for every binding. An empty plan needs no key. The classifier handles common CREATE TABLE, INDEX and VIEW statements, ALTER TABLE ADD, simple INSERT and SELECT, and UPDATE or DELETE with a top-level WHERE. It ignores comments and quoted content and checks syntax with Node's built-in SQLite parser (use Node 22.13+). DROP, ALTER RENAME or DROP, unscoped UPDATE or DELETE, and unfamiliar or malformed statements require owner review. A WHERE clause can still match every row. Review the actual SQL.

For H20 owner acceptance of possible data loss, put exactly `-- devops:destructive` on the first line of **each** destructive file and explicitly set `allow-destructive: true` under the calling release job's `with` for the reviewed release. The boolean defaults to false. Keep approval scoped to that release.

For each database with pending migrations, the hub records a Time Travel bookmark and encrypts a remote export with AES-256-GCM. It uploads to `<bucket>/<owner>/<repo>/<database_name>/<UTC>-<commit-sha>.sql.enc` and removes the temporary files even on failure. All backups must succeed before the first apply. The step summary contains counts, bookmark IDs and object paths. Migrations, deployment and smoke are separate operations. A later failure can leave changes in place. Avoid concurrent writers or other migration jobs during the release.

### Manual D1 recovery

Pause writes and confirm the account, database ID and stage against the affected release. Use the bookmark from that run's summary while it remains available. **Time Travel restore overwrites the database in place**, including writes since the bookmark. Run with the intended database selected. When using the generated config, append `--config wrangler.json --env staging` or `--config wrangler.json --env production`.

```sh
wrangler d1 time-travel restore <db> --bookmark <id>
```

Alternatively, download the summary's R2 object to a private recovery directory as `backup.sql.enc`. Load the original key from your secret store into the environment. The binary format is a 12-byte IV, ciphertext, then a 16-byte GCM tag. This example assumes the export fits in memory. It authenticates the complete export before creating a plaintext file.

```sh
node --input-type=module <<'JS'
import { createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const bytes = readFileSync('backup.sql.enc');
const key = Buffer.from(process.env.BACKUP_ENCRYPTION_KEY, 'base64');
const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
decipher.setAuthTag(bytes.subarray(-16));
const sql = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
writeFileSync('backup.sql', sql, { flag: 'wx', mode: 0o600 });
JS
```

Verify the recovered data in a fresh database before switching traffic. Protect and remove the plaintext after use. v1 does not automate recovery or rollback.

## Publish a static website

[website.yml](.github/workflows/website.yml) has three modes. `check` validates the build and runs Wrangler's dry run without a token. `upload` stores a Worker version but leaves it offline and returns its version ID. `go-live` sends a chosen version to 100% traffic and can attach a custom domain. The Worker must already exist, and the run must be on the default branch. The artifact contains static files only; top-level `_worker.js` and hidden paths are refused, except `.well-known/` and `.assetsignore`.

This caller runs manually. Select `upload` to build and upload a version, then enter its returned version ID on a later `go-live` run. Set `version` to an earlier version ID to go back.

```yaml
name: Website
on:
  workflow_dispatch:
    inputs:
      mode:
        type: choice
        options: [upload, go-live]
        required: true
      version:
        type: string
        required: false
jobs:
  build:
    if: inputs.mode == 'upload'
    uses: astronlabltd/devops-pkg/.github/workflows/build.yml@HUB_SHA # v1
    with:
      artifact-path: dist
  upload:
    if: inputs.mode == 'upload'
    needs: build
    uses: astronlabltd/devops-pkg/.github/workflows/website.yml@HUB_SHA # v1
    with:
      mode: upload
      worker: example-site
      account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
      artifact-name: ${{ needs.build.outputs.artifact-name }}
      digest: ${{ needs.build.outputs.digest }}
      compatibility-date: '2025-01-01'
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
  go-live:
    if: inputs.mode == 'go-live'
    uses: astronlabltd/devops-pkg/.github/workflows/website.yml@HUB_SHA # v1
    with:
      mode: go-live
      worker: example-site
      account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
      domain: www.example.com
      version: ${{ inputs.version }}
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Before attaching a domain, the hub refuses if A, AAAA or CNAME records already exist, or if another Worker owns the address. Clear those records yourself before retrying. The token needs Workers **Editor** on that one Worker. To attach a domain, it also needs **Zone > Workers Routes > Write** on that zone. After the address is attached, Workers Editor is enough for later go-live runs.

## Publish to Google Play

[play.yml](.github/workflows/play.yml) takes the `signed-<artifact-name>` bundle that release uploaded and sends it to one Play track. Sign-in is keyless: GitHub's OIDC token is exchanged for a short-lived Google token, so no service-account key is stored. It defaults to a **draft** on the **internal** track. Nothing reaches testers or users until the caller asks for `status: completed`.

The hub holds no app IDs. Each caller passes its own `package-name`, and the upload stops if the bundle was built for a different one.

```yaml
  play:
    needs: [build, release]
    permissions:
      contents: read
      id-token: write
    uses: astronlabltd/devops-pkg/.github/workflows/play.yml@HUB_SHA # v1
    with:
      artifact-name: ${{ needs.build.outputs.artifact-name }}
      package-name: ${{ vars.PLAY_PACKAGE_NAME }}
      gcp-workload-identity-provider: ${{ vars.GCP_PROVIDER }}
      gcp-service-account: ${{ vars.PLAY_SERVICE_ACCOUNT }}
```

| Input | Value |
| --- | --- |
| `artifact-name` | The build artifact that release signed |
| `package-name` | Application ID of the app, for example `com.example.app` |
| `gcp-workload-identity-provider` | `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` |
| `gcp-service-account` | Service account email |
| `track` | `internal` (default), `alpha`, `beta` or `production` |
| `status` | `draft` (default) or `completed` |
| `release-notes` | Optional, `en-US`, up to 500 characters |
| `send-for-review` | `false` (default) or `true` |

The upload asks Google to hold its changes, and any other unsent Play Console changes, out of review. Google refuses that for some app states and says so; the run then fails with nothing committed. Check Publishing overview before retrying with `send-for-review: true`, because everything waiting there can go to review with the upload. A review already in progress always stops the upload instead of being cancelled.

The job runs on the same events as release, on a GitHub-hosted runner, and has no `secrets` mapping. Signing stays in release, which holds the upload key and has no OIDC token. To require an approval before a production upload, gate the caller's own workflow.

### One-time Google setup

1. In a Google Cloud project enable the Google Play Android Developer API, the IAM Service Account Credentials API and the Security Token Service API.
2. Create a service account with no project roles.
3. Create a Workload Identity pool and an OIDC provider for `https://token.actions.githubusercontent.com`. Map `google.subject=assertion.sub` and `attribute.repository_id=assertion.repository_id`. Set the attribute condition to your numeric owner ID and this workflow: `assertion.repository_owner_id == '<id>' && assertion.job_workflow_ref.startsWith('astronlabltd/devops-pkg/.github/workflows/play.yml@')`.
4. Grant `roles/iam.workloadIdentityUser` on the service account to `principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/attribute.repository_id/<repository id>` for each app repository.
5. In Play Console invite the service account and give it release permissions for those apps only.

A new app's first bundle may still have to be uploaded by hand in Play Console; this has not been tried through the API.

## Security model

- Build output is fully caller-controlled, including the manifest, tar, checksum and reported digest. The digest check only detects changes in transit between upload and download. Protect changes to CI, the default branch, release tags and dispatch access. Review build code and use narrowly scoped credentials.
- Build declares only read access to contents and accepts no secrets. Never give build runners ambient credentials or place secrets in source, CI output or generated files. The hub cannot redact arbitrary files produced by caller code.
- Release repeats the event guard and requests Ubuntu 24.04. Its first step fails unless the runner reports `github-hosted`. It skips PRs and ordinary branch pushes. Dispatch is allowed on the selected ref.
- Release checks both the digest and checksum file before reading the tar. It rejects links, traversal and duplicate paths and copies only the selected payload to a fixed destination. The only checkout is the pinned hub, with credential persistence disabled. The verifier reads the schema from that checkout. Release never checks out the caller.
- Pass secrets explicitly in the calling release job. Cloudflare credentials are scoped to migration and deploy steps. Only the migration step receives the backup key. Android secrets are scoped to signing. Credential-bearing tool output is suppressed. The keystore is created under `RUNNER_TEMP` with mode 0600 and removed by a failing-on-error `always()` step before upload. No credentials go to caches, summaries or step outputs. Build and release lint reject `id-token`. Only two fixed jobs may request it, the AgentSecret checks job (see below) and the Play upload job (see above), and neither holds secrets.

### Updating the hub pin

Reusable workflows run in the caller's repository context. The hub uses a separate `HUB_REF` in [release.yml](.github/workflows/release.yml), [play.yml](.github/workflows/play.yml), [agentsecret.yml](.github/workflows/agentsecret.yml) and [website.yml](.github/workflows/website.yml), so each pinned checkout supplies the reviewed hub tools. Every caller needs read access to that hub commit through the checkout token, including for verify-only releases. A caller-scoped token may lack access to a separate private hub.

For a hub release, commit the reviewed tools, schema and dependency files first. Set `HUB_REF` to that commit's full lowercase SHA in the workflow commit. Pin callers to the workflow commit. Keep both commits reachable. Merge the branch, never squash it. Tag each `HUB_REF` commit as `tools-<sha7>` using the first seven characters of its SHA and publish the tag with the release.

The self-test reads `HUB_REF` from the release workflow and requires `git diff --exit-code "$HUB_REF" HEAD -- deploy schemas scripts/release-d1.mjs` to pass. Local tests run the same check when the pinned commit is available. Lint checks the pin format, repository, checkout options and install command offline.

## AgentSecret status checks

[agentsecret.yml](.github/workflows/agentsecret.yml) runs brokered calls through AgentSecret (`asec`) without putting a secret on the runner. Each check exchanges a fresh GitHub OIDC assertion for a proxy-only session at `https://agentsecret.astronlab.com`, sends one `GET` or `HEAD` through the named alias, and reports only the upstream status. A non-2xx status, a refused exchange or a malformed reply fails the job.

```yaml
  agentsecret:
    needs: release
    permissions:
      contents: read
      id-token: write
    uses: astronlabltd/devops-pkg/.github/workflows/agentsecret.yml@HUB_SHA # v1
    with:
      checks: '[{"alias":"CLOUDFLARE_API","url":"https://api.cloudflare.com/client/v4/user/tokens/verify"}]'
```

- `checks` is a JSON array of 1 to 8 objects with `alias`, `url` and optional `method` (`GET` default, or `HEAD`). URLs must be public HTTPS hostnames without credentials, port or fragment. The broker still enforces each alias's own destination and method policy.
- The job uses the same event guard as release (default-branch push, tag push or dispatch), runs on a GitHub-hosted runner and has no `secrets` mapping. Keep Cloudflare and Android credentials in the release job.
- The hub script [deploy/agentsecret.mjs](deploy/agentsecret.mjs) installs the CLI version pinned in [deploy/agentsecret.json](deploy/agentsecret.json). It requires the asset's SHA-256 and runs `gh attestation verify` against the tagged `cli-release.yml` on a hosted runner before use. The CLI receives only the OIDC request variables and the broker origin. Self-test verifies the pin on every push.
- To bump the CLI, change the version and digest in the pin from a release whose attestation verifies, then move `HUB_REF` as for any tool change.
- Calls succeed only after the broker trusts the caller (R-9b). The owner approves one envelope (H18): `issuer` GitHub, `audience` the broker origin, `repository_owner_id`, the enrolled `repository_id`, `job_workflow_ref` `astronlabltd/devops-pkg/.github/workflows/agentsecret.yml@<hub sha>` with the same `job_workflow_sha`, the allowed caller ref, `push`/`workflow_dispatch`, `runner_environment` `github-hosted`, an alias ceiling and scope `secrets:proxy` only. Each hub release that changes this workflow adds its new SHA to that rule before callers move their pin. Delivering static secrets to CI (R-11) is not part of this workflow.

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

Run `node --test` and `node scripts/hub-lint.mjs` (or `npm test` and `npm run lint`). Tests exercise the Python build steps, Bash release steps and Node scripts locally with stand-ins for external tools. No npm install or network is required. The policy checker accepts a strict two-space block YAML subset, including the shared release steps anchor. It checks each release script against the approved Bash commands. D1 and website tests inject fake tools and exercise refusal paths. Use `actionlint` for general workflow syntax when available. The self-test calls local workflows with the fixture on pushes and PRs. The release guard still applies.

Next steps include AgentSecret R-11 static delivery and R-10 minted tokens.
