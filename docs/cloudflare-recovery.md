# Cloudflare recovery operations

> **Status in this repository:** only the helper `scripts/cloudflare-recovery.mjs`
> and its tests are here. The reusable workflow
> (`.github/workflows/cloudflare-recovery.yml`), the deploy workflow that calls
> it and the receipts in `docs/evidence/dp-001/` stayed in the legacy repository
> history. Text below that mentions them describes the legacy setup.

The reusable recovery workflow is `.github/workflows/cloudflare-recovery.yml`.
It accepts only the existing Cloudflare caller allowlist, checks out the caller
source at its full commit SHA, and checks out this helper at
`github.workflow_sha`. Every run requires a protected `staging` or `production`
environment and `review_approved: true`. Production also requires the explicit
`allow_production: true` input. The recovery and deployment workflows share an
environment-wide concurrency key, so only one Cloudflare operation can mutate
resources in a protected environment at a time.

The reusable workflow maps `staging` to the repository's existing GitHub
environment `stage (Preview)` and maps `production` to `production`. At the
2026-10-06 inspection, `stage (Preview)` had no required-reviewer rule and no
environment-scoped Cloudflare secrets. Configure those protections and secrets
before using the GitHub Actions workflow for a live operation. This task's
remote drills use the already-authenticated local Wrangler session and do not
count as a GitHub Actions environment-approval run.

The deploy workflow routes D1 changes through the same migration helper. A D1
caller must now provide `d1_database_id`, `d1_migrations_path`, and
`d1_backup_bucket`. Wrangler receives a short-lived configuration whose
`migrations_dir` points inside the immutable source checkout; no unsupported
`--directory` switch is used. Configure `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`, and `BACKUP_ENCRYPTION_KEY` as protected environment
secrets. The backup key is base64 for 32 random bytes. The dedicated R2 bucket
name is a non-secret workflow input. Do not pass credentials as workflow
inputs.

## Operations

The helper is `scripts/cloudflare-recovery.mjs` and uses Node's built-in
crypto, filesystem, process, and fetch APIs. Wrangler is pinned to `4.128.0`.
Plaintext SQL exists only in mode-0600 temporary files. The helper encrypts each
backup with AES-256-GCM, binds environment, source SHA, run ID and database ID
as authenticated metadata, uploads it to a unique R2 key, reads it back, and
verifies its digest and authenticated plaintext before migration. Raw
subprocess output is captured in private memory and omitted from receipts.

For the reusable workflow, set `operation` to exactly one of `migrate`,
`restore`, or `rollback` and provide only that operation's inputs:

- `migrate`: `database_name`, `expected_database_id`,
  `migrations_directory`, and `backup_bucket`.
- `restore`: the source `database_name` and `expected_database_id`,
  `backup_bucket`, `backup_object_key`, `backup_run_id`, `backup_source_sha`,
  `expected_backup_sha256`, and the separately identified empty
  `destination_database_name` and `destination_database_id`.
 - `rollback`: `worker_name`, the exact `previous_version_id`, a disposable
   `worker_check_url` on `workers.dev`, and the required
   `worker_check_expected_label`. The URL response must report that label in
   `versionLabel` and `database: "connected"`; a missing or failed response
   fails the operation.

 Release-index backup and restore check each referenced object key with the
 pinned CLI `r2 object get` probe and refuse destination conflicts before
 writing.

Each successful run writes a versioned, redacted JSON receipt and uploads that
receipt as a separate 90-day artifact. The receipt contains resource IDs,
digests, assertion results, tool versions, and exact credential-free argument
arrays. It never contains SQL, row data, keys, tokens, or subprocess output.
Restore refuses any destination containing application tables, imports only
after matching the encrypted-object digest, authenticated provenance, source
resource identity, and SQL payload digest, then compares the restored export
with the original schema, rows, and `d1_migrations` history. Cloudflare system
tables are excluded from the emptiness check. Worker rollback verifies the
requested prior version and resulting active deployment; it does not restore
D1.

## Local invocation shape

The following command shapes are for controlled disposable drills only. They
name bindings, not secret values. Run them from a clean checkout of the
allowlisted immutable source commit with the helper available from the matching
devops-pkg workflow SHA:

```sh
OPERATION=migrate DEPLOYMENT_ENVIRONMENT=staging SOURCE_SHA="$SOURCE_SHA" \
  SOURCE_REPOSITORY=astronlabltd/devops-pkg \
  SOURCE_DIRECTORY=../source CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" \
  CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
  BACKUP_ENCRYPTION_KEY="$BACKUP_ENCRYPTION_KEY" \
  DATABASE_NAME="$DATABASE_NAME" EXPECTED_DATABASE_ID="$EXPECTED_DATABASE_ID" \
  MIGRATIONS_DIRECTORY="$MIGRATIONS_DIRECTORY" BACKUP_BUCKET="$BACKUP_BUCKET" \
  node scripts/cloudflare-recovery.mjs
```

For restore, replace migration fields with `BACKUP_OBJECT_KEY`,
`BACKUP_RUN_ID`, `BACKUP_SOURCE_SHA`, `EXPECTED_BACKUP_SHA256`,
`DESTINATION_DATABASE_NAME`, and `DESTINATION_DATABASE_ID`. For rollback,
provide `WORKER_NAME`, `PREVIOUS_VERSION_ID`, `WORKER_CHECK_URL`, and
`WORKER_CHECK_EXPECTED_LABEL`. The helper validates operation-specific inputs and rejects
traversal, symlink escapes, irrelevant fields, identity conflicts, and
unapproved production execution before mutation.

The exact resolved subprocess argument arrays from each real staging drill are
recorded in `docs/evidence/dp-001/`; that directory contains redacted receipts
only. The receipt `sourceSha` is the full immutable caller SHA. The
`backupSourceSha` is the SHA recorded by the migration that created the backup.

## Release-index recovery boundary

The fixture helpers use the current Serious Skills `releases` row fields:
`product`, `version`, `published_at`, `minimum_cli_version`, `sha256`,
`ed25519_signature`, `artifact_id`, `artifact_size`, `manifest_r2_key`,
`manifest_sha256`, and `immutable_at`. Both the immutable private-R2 manifest
and archive object are included in the encrypted bundle. Restore rejects
existing destination keys; acceptance rejects an empty index, missing or empty
objects, digest/size mismatches, and a failed signature-verifier result.

The release helpers accept Serious Skills' existing
`verifyReleasePublication({ bucket, record, publicKey })` verifier contract.
The verified immutable source module and trusted runtime public key must be
bound by the release owner before a real release-index workflow can run. The
repository currently has no confirmed immutable Serious Skills GitHub source
identity or trusted public-key binding. Therefore this change does not claim a
remote release-index backup, restore, or SS-005 acceptance. Its real drill is
**pending SS-002**, which must produce the first non-empty signed release.

## 2026-10-06 remote staging drill

All three database operations succeeded against uniquely named disposable
Cloudflare staging resources using Wrangler `4.128.0`. The migration exported
and authenticated an AES-256-GCM backup before applying the fixture migration.
The restore used that exact backup on a newly created empty database and
matched the complete exported schema, rows, and migration history. The Worker
drill deployed compatible `first` and `second` versions against synthetic D1,
confirmed the second response, rolled back to the recorded first version, and
confirmed the first response still reached D1. Receipts contain only
identifiers, digests, assertions, and command arguments; the generated key,
plaintext SQL, raw responses, and subprocess output were not retained.

The Cloudflare account's D1 database limit required serial resource reuse: the
source was deleted after the backup and migration assertions, before the fresh
restore database was created. The Worker used a separate disposable D1. Every
task-created D1, Worker, backup object, and backup bucket was deleted; follow-up
remote lookups confirmed absence. See the resource ledger and cleanup receipt.

These were direct remote invocations of the checked-in shared helper, not
GitHub Actions runs. At inspection, the existing staging GitHub environment
had no environment-scoped Cloudflare credentials or required-reviewer rule; the
reusable workflow correctly remains protected and the setup prerequisite is
recorded above. The operation receipts are the live Cloudflare evidence.

The migration receipt's immutable helper source is `60273385c2fc8eb04975b7581f686ab294c8c98a`;
the restore used the same helper source and backup provenance. The rollback
receipt used `f6e7cd8ac3340a411fce7c8be93d454e0218d010`, which includes the
verified Wrangler launcher and active-version response parsing fixes.
`docs/evidence/dp-001/` contains the exact resolved command arrays and the
redacted results for each operation.

## Drill evidence

`docs/evidence/dp-001/` records each operation's status separately, the
disposable resource ledger, exact credential-free commands, tool versions,
assertions, and exact-resource cleanup. Only a successful remote staging run
counts as a database drill. Unit fixtures and local command tests do not count
as remote proof.
