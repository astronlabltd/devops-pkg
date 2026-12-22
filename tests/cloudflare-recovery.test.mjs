import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  checkedPath,
  canonicalDump,
  createReleaseIndexBackup,
  decryptBackup,
  encryptBackup,
  parseInputs,
  RecoveryError,
  restoreReleaseIndexBackup,
  runRecovery,
  resolveWorkflowCheckoutInputs,
  validateSnapshot,
  verifyReleaseIndex,
} from '../scripts/cloudflare-recovery.mjs';

const SOURCE_SHA = 'a'.repeat(40);
const DB_ID = 'd1-staging-id';
const DEST_ID = 'd1-destination-id';
const RUN_ID = '4815162342';
const KEY = Buffer.alloc(32, 7);
const { privateKey: FIXTURE_PRIVATE, publicKey: FIXTURE_PUBLIC } = generateKeyPairSync('ed25519');

function fixtureReleaseVerifier({ bucket, record, publicKey }) {
  return Promise.all([bucket.get(record.manifest_r2_key), bucket.get(record.artifact_id)]).then(async ([manifestObject, archiveObject]) => {
    if (!manifestObject || !archiveObject) return false;
    const manifestBytes = Buffer.from(await manifestObject.arrayBuffer());
    const archiveBytes = Buffer.from(await archiveObject.arrayBuffer());
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
    const signedManifest = {
      product: manifest.product,
      version: manifest.version,
      publishedAt: manifest.publishedAt,
      minimumCliVersion: manifest.minimumCliVersion,
      sha256: manifest.sha256,
      artifactId: manifest.artifactId,
      artifactSize: manifest.artifactSize,
    };
    const signedBytes = Buffer.from(JSON.stringify(signedManifest));
    const key = typeof publicKey === 'string' ? createPublicKey(Buffer.from(publicKey, 'base64')) : publicKey;
    return manifest.ed25519Signature === record.ed25519_signature
      && manifest.product === record.product && manifest.version === record.version
      && manifest.publishedAt === record.published_at && manifest.minimumCliVersion === record.minimum_cli_version
      && manifest.sha256 === record.sha256 && manifest.artifactId === record.artifact_id
      && manifest.artifactSize === record.artifact_size && sha(manifestBytes) === record.manifest_sha256
      && sha(archiveBytes) === record.sha256 && archiveBytes.length === record.artifact_size
      && verify(null, signedBytes, key, Buffer.from(record.ed25519_signature, 'base64'));
  }).catch(() => false);
}

function env(operation, extra = {}) {
  return {
    OPERATION: operation,
    DEPLOYMENT_ENVIRONMENT: 'staging',
    SOURCE_REPOSITORY: 'astronlabltd/devops-pkg',
    SOURCE_SHA,
    CLOUDFLARE_ACCOUNT_ID: 'account-staging',
    ...extra,
  };
}

function migrateInputs(extra = {}) {
  return parseInputs(env('migrate', {
    DATABASE_NAME: 'fixture-db',
    EXPECTED_DATABASE_ID: DB_ID,
    MIGRATIONS_DIRECTORY: 'migrations',
    BACKUP_BUCKET: 'recovery-backups',
    ...extra,
  }));
}

async function workspace() {
  const root = await mkdtemp(resolve(tmpdir(), 'recovery-test-'));
  await (await import('node:fs/promises')).mkdir(resolve(root, 'migrations'));
  return root;
}

test('rejects path traversal, conflicting restore identities, and irrelevant inputs', () => {
  assert.throws(() => parseInputs(env('migrate', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID,
    MIGRATIONS_DIRECTORY: '../outside', BACKUP_BUCKET: 'recovery-backups',
  })), { code: 'PATH_ESCAPE' });
  assert.throws(() => parseInputs(env('migrate', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID,
    MIGRATIONS_DIRECTORY: 'migrations', BACKUP_BUCKET: 'recovery-backups', PREVIOUS_VERSION_ID: 'unexpected',
  })), { code: 'IRRELEVANT_INPUT' });
  assert.throws(() => parseInputs(env('restore', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID,
    BACKUP_BUCKET: 'recovery-backups', BACKUP_OBJECT_KEY: `cloudflare-recovery/staging/astronlabltd--devops-pkg/${SOURCE_SHA}/${RUN_ID}/source/db.enc`,
    BACKUP_RUN_ID: RUN_ID, EXPECTED_BACKUP_SHA256: 'b'.repeat(64), BACKUP_SOURCE_SHA: SOURCE_SHA,
    DESTINATION_DATABASE_NAME: 'fixture-db', DESTINATION_DATABASE_ID: DB_ID,
  })), { code: 'CONFLICTING_IDENTITIES' });
});

test('resolves called workflow checkout independently from a different caller commit', () => {
  const callerSha = '1'.repeat(40); const calledSha = '2'.repeat(40);
  assert.deepEqual(resolveWorkflowCheckoutInputs({ workflowRepository: 'astronlabltd/devops-pkg', workflowSha: calledSha, callerSha }), {
    repository: 'astronlabltd/devops-pkg', ref: calledSha, expectedHelperSha: calledSha, callerSha,
  });
  assert.notEqual(callerSha, calledSha);
});

test('SQL snapshots require terminated statements and recoverable schema and rows', () => {
  assert.deepEqual(validateSnapshot(Buffer.from('CREATE TABLE t (id INTEGER PRIMARY KEY);\nINSERT INTO t VALUES (1);\n')).tables, ['t']);
  for (const sql of ['', 'INSERT INTO t VALUES (1);', 'CREATE TABLE t (value TEXT); INSERT INTO t VALUES (\'unfinished);', 'CREATE TABLE t (id INTEGER)', 'CREATE TABLE t ((id INTEGER);']) {
    assert.throws(() => validateSnapshot(Buffer.from(sql)), { code: sql ? 'INVALID_EXPORT' : 'EMPTY_EXPORT' });
  }
});

test('SQL snapshots accept sqlite_sequence rows only for AUTOINCREMENT tables', () => {
  const sequence = 'DELETE FROM sqlite_sequence;\nINSERT INTO "sqlite_sequence" ("name","seq") VALUES(\'t\',1);';
  const schema = 'CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT);\n';
  assert.deepEqual(validateSnapshot(Buffer.from(`${schema}INSERT INTO t VALUES(1);\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE "例" (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}`)).tables, ['例']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE 例 (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}`)).tables, ['例']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE "𝒳😀" (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}`)).tables, ['𝒳😀']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER, PRIMARY KEY(id AUTOINCREMENT));\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER, PRIMARY KEY((id) AUTOINCREMENT));\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER PRIMARY KEY \uFEFF AUTOINCREMENT);\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER, PRIMARY KEY((id) \uFEFF AUTOINCREMENT));\n${sequence}`)).tables, ['t']);
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (id\uFEFFAUTOINCREMENT INTEGER, PRIMARY KEY((id\uFEFFAUTOINCREMENT)));\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE '例' (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}`)).tables, ['例']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE 'it''s' (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}`)).tables, ["it's"]);
  assert.deepEqual(validateSnapshot(Buffer.from("CREATE TABLE 'it''s' (id INTEGER PRIMARY KEY); INSERT INTO 'it''s' VALUES(1);")).tables, ["it's"]);
  assert.deepEqual(validateSnapshot(Buffer.from('CREATE TEMP TABLE temp.t (id INTEGER PRIMARY KEY); INSERT INTO temp.t VALUES(1);')).tables, ['temp.t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`${schema}CREATE TEMP TABLE audit (id INTEGER); INSERT INTO audit VALUES(1); ${sequence}`)).tables, ['t', 'temp.audit']);
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TABLE "temp.t" (id INTEGER); INSERT INTO temp.t VALUES(1);')), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TEMP TABLE temp.sqlite_sequence(name TEXT, seq INTEGER); INSERT INTO temp.sqlite_sequence VALUES(\'t\',1);')), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TEMP TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT); CREATE TABLE u(id INTEGER); INSERT INTO main.sqlite_sequence VALUES(\'t\',1);')), { code: 'INVALID_EXPORT' });
  assert.doesNotThrow(() => validateSnapshot(Buffer.from('CREATE TEMP TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO temp.sqlite_sequence VALUES(\'t\',1);')));
  assert.doesNotThrow(() => validateSnapshot(Buffer.from('CREATE TEMP TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO sqlite_sequence VALUES(\'t\',1);')));
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (id AUTOINCREMENT INTEGER, PRIMARY KEY((id AUTOINCREMENT)));\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TEMP TABLE temp.t (id INTEGER PRIMARY KEY); INSERT INTO temp.missing VALUES(1);')), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER --\r PRIMARY KEY AUTOINCREMENT\n);\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TABLE t (id INTEGER); -- hidden\r CREATE TABLE missing (id INTEGER);\nINSERT INTO missing VALUES(1);')), { code: 'INVALID_EXPORT' });
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER, PRIMARY KEY(id DESC AUTOINCREMENT));\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER, PRIMARY KEY(id COLLATE "NOCASE" ASC AUTOINCREMENT));\n${sequence}`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE "main"."t" (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}INSERT INTO "main"."t" VALUES(1);\n`)).tables, ['t']);
  assert.deepEqual(validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT);\n${sequence}INSERT/* c */ INTO t VALUES(1);\n`)).tables, ['t']);
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}${sequence}INSERT INTO "temp"."t" VALUES(1);\n`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}${sequence}INSERT INTO "main"."missing" VALUES(1);\n`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER PRIMARY KEY);\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (v TEXT DEFAULT 'AUTOINCREMENT');\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (x$AUTOINCREMENT TEXT);\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (x AUTOINCREMENT TEXT);\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from('CREATE TABLE main.sqlite_sequence (name TEXT, seq INTEGER); INSERT INTO main.sqlite_sequence VALUES(\'t\',1);')), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE sqlite_sequence (name TEXT, seq INTEGER);\n${sequence}`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}INSERT INTO "sqlite_sequence extra" VALUES (1);`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}INSERT INTO "sqlite_sequence"."extra" VALUES (1);`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}INSERT INTO "sqlite_sequence" . "extra" VALUES (1);`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}INSERT INTO "sqlite_sequence"/* comment */."extra" VALUES (1);`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`CREATE TABLE t (id INTEGER PRIMARY KEY);\nREPLACE INTO "sqlite_sequence" ("name","seq") VALUES('t',1);`)), { code: 'INVALID_EXPORT' });
  assert.throws(() => validateSnapshot(Buffer.from(`${schema}${sequence}\nINSERT INTO missing VALUES(1);`)), { code: 'INVALID_EXPORT' });
});

test('SQL canonicalization preserves multiline text and significant whitespace inside literals', () => {
  const a = Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('alpha\n-- content');\n");
  const b = Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('alpha\nother');\n");
  const c = Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('alpha  ');\n");
  assert.notEqual(canonicalDump(a), canonicalDump(b));
  assert.notEqual(canonicalDump(c), canonicalDump(Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('alpha');\n")));
});

test('SQL canonicalization preserves CRLF bytes inside literals', () => {
  const crlf = Buffer.from("CREATE TABLE t (v TEXT);\r\nINSERT INTO t VALUES ('line1\r\nline2');\r\n");
  const lf = Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('line1\nline2');\n");
  assert.notEqual(canonicalDump(crlf), canonicalDump(lf));
  assert.equal(canonicalDump(crlf), canonicalDump(Buffer.from("CREATE TABLE t (v TEXT);\nINSERT INTO t VALUES ('line1\r\nline2');\n")));
});

test('rejects symlink paths escaping the immutable source checkout', async () => {
  const root = await workspace();
  const outside = await mkdtemp(resolve(tmpdir(), 'outside-migrations-'));
  try {
    await (await import('node:fs/promises')).symlink(outside, resolve(root, 'escape'));
    await assert.rejects(checkedPath(root, 'escape'), { code: 'PATH_ESCAPE' });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('AES-GCM backup authenticates bytes and binds environment, source, run, and database', () => {
  const dump = Buffer.from('CREATE TABLE baseline (id INTEGER PRIMARY KEY);\n');
  const metadata = { environment: 'staging', sourceRepository: 'astronlabltd/devops-pkg', sourceSha: SOURCE_SHA, runId: RUN_ID, resourceId: DB_ID, resourceName: 'fixture-db' };
  const envelope = encryptBackup(dump, KEY, metadata);
  assert.deepEqual(decryptBackup(envelope, KEY, metadata).plaintext, dump);
  const tampered = Buffer.from(envelope);
  tampered[tampered.length - 5] ^= 1;
  assert.throws(() => decryptBackup(tampered, KEY, metadata), { code: 'BACKUP_AUTHENTICATION_FAILED' });
  assert.throws(() => decryptBackup(envelope, KEY, { ...metadata, resourceId: DEST_ID }), { code: 'BACKUP_AUTHENTICATION_FAILED' });
});

test('migration export or backup failure prevents migration', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: 'fixture-db', uuid: DB_ID }), command: args };
    if (args[0] === 'd1' && args[1] === 'export') throw new Error('sensitive raw output must not escape');
    if (args[0] === 'd1' && args[1] === 'migrations') assert.fail('migration ran after export failure');
    return { stdout: '', command: args };
  };
  const receipt = await runRecovery(migrateInputs(), { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.status, 'failed');
  assert.match(receipt.failure.message, /withheld/);
  assert.equal(JSON.stringify(receipt).includes('sensitive raw output'), false);
  assert.equal(calls.some((args) => args[1] === 'migrations'), false);
});

test('malformed nonempty D1 export fails before encrypted persistence or migration', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY; process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: 'fixture-db', uuid: DB_ID }) };
    if (args[0] === 'd1' && args[1] === 'export') writeFileSync(args[args.indexOf('--output') + 1], "CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('broken);");
    return { stdout: '', command: args };
  };
  const result = await runRecovery(migrateInputs(), { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(result.failure.code, 'INVALID_EXPORT');
  assert.equal(calls.some((args) => args[1] === 'migrations'), false);
  assert.equal(calls.some((args) => args[0] === 'r2'), false);
});

test('migration persists encrypted export before applying configured migrations', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const calls = [];
  let encryptedBackup;
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: 'fixture-db', uuid: DB_ID }), command: args };
    if (args[0] === 'd1' && args[1] === 'export') writeFileSync(args[args.indexOf('--output') + 1], 'CREATE TABLE baseline (id INTEGER PRIMARY KEY);\n');
    if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'put') {
      const file = args[args.indexOf('--file') + 1];
      encryptedBackup = readFileSync(file);
      assert.equal(encryptedBackup.includes(Buffer.from('CREATE TABLE baseline')), false);
    }
    if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'get') writeFileSync(args[args.indexOf('--file') + 1], encryptedBackup);
    return { stdout: '', command: ['npx', 'wrangler', ...args] };
  };
  const receipt = await runRecovery(migrateInputs(), { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.failure));
  assert.deepEqual(calls.filter((args) => args[0] === 'd1').map((args) => args[1]), ['info', 'export', 'migrations']);
  assert.equal(calls.findIndex((args) => args[0] === 'r2'), 2);
  assert.equal(receipt.backup.encryption, 'AES-256-GCM');
  assert.equal(receipt.commands.at(-1).includes('--config'), true);
  assert.deepEqual(receipt.commands.at(-1).slice(0, 4), ['npx', '--yes', '--package=wrangler@4.128.0', 'wrangler']);
  const recorded = JSON.stringify(receipt.commands);
  assert.equal(recorded.includes(tmpdir()), false, 'receipts must not retain private temporary paths');
  assert.equal(receipt.commands.at(-1).includes('<PRIVATE_EPHEMERAL_CONFIG>'), true);
  assert.equal(receipt.commands.some((args) => args.includes('<PRIVATE_TMP_FILE>')), true);
  assert.equal(await (await import('node:fs/promises')).readdir(root).then((files) => files.some((file) => file.startsWith('.devops-recovery-'))), false);
});

test('restore refuses populated destination and does not download or import a backup', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('restore', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID,
    BACKUP_BUCKET: 'recovery-backups', BACKUP_OBJECT_KEY: `cloudflare-recovery/staging/astronlabltd--devops-pkg/${SOURCE_SHA}/${RUN_ID}/d1/backup.enc`,
    BACKUP_RUN_ID: RUN_ID, EXPECTED_BACKUP_SHA256: 'b'.repeat(64), BACKUP_SOURCE_SHA: SOURCE_SHA,
    DESTINATION_DATABASE_NAME: 'fixture-restore', DESTINATION_DATABASE_ID: DEST_ID,
  }));
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: args[2], uuid: DEST_ID }), command: args };
    if (args[0] === 'd1' && args[1] === 'execute') return { stdout: JSON.stringify([{ results: [{ name: 'acfX_orders' }] }]), command: args };
    return { stdout: '', command: args };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: '4815162343', attempt: '1' });
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.failure.code, 'DESTINATION_NOT_EMPTY');
  assert.equal(calls.some((args) => args[0] === 'r2' || args[1] === 'execute' && args.includes('--file')), false);
});

test('restore fails closed when destination emptiness response shape is unknown', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('restore', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID, BACKUP_BUCKET: 'recovery-backups',
    BACKUP_OBJECT_KEY: `cloudflare-recovery/staging/astronlabltd--devops-pkg/${SOURCE_SHA}/${RUN_ID}/d1/backup.enc`,
    BACKUP_RUN_ID: RUN_ID, EXPECTED_BACKUP_SHA256: 'b'.repeat(64), BACKUP_SOURCE_SHA: SOURCE_SHA,
    DESTINATION_DATABASE_NAME: 'fixture-restore', DESTINATION_DATABASE_ID: DEST_ID,
  }));
  const calls = [];
  const runner = (args) => { calls.push(args); if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: args[2], uuid: DEST_ID }) }; if (args[1] === 'execute') return { stdout: '{"unexpected":true}' }; return { stdout: '' }; };
  const result = await runRecovery(inputs, { runner, workspace: root, runId: '4815162343', attempt: '1' });
  assert.equal(result.failure.code, 'INVALID_CLOUDFLARE_RESPONSE');
  assert.equal(calls.some((args) => args[0] === 'r2'), false);
});

test('restore authenticates the exact backup, imports into an empty identified database, and verifies the export', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const dump = Buffer.from('CREATE TABLE recovery_baseline (id INTEGER PRIMARY KEY, marker TEXT);\nINSERT INTO recovery_baseline VALUES (1, \'baseline\');\n');
  const encrypted = encryptBackup(dump, KEY, { environment: 'staging', sourceRepository: 'astronlabltd/devops-pkg', sourceSha: SOURCE_SHA, runId: RUN_ID, resourceId: DB_ID, resourceName: 'fixture-db' });
  const inputs = parseInputs(env('restore', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID, BACKUP_BUCKET: 'recovery-backups',
    BACKUP_OBJECT_KEY: `cloudflare-recovery/staging/astronlabltd--devops-pkg/${SOURCE_SHA}/${RUN_ID}/${DB_ID}/snapshot.enc`,
    BACKUP_RUN_ID: RUN_ID, EXPECTED_BACKUP_SHA256: createHash('sha256').update(encrypted).digest('hex'), BACKUP_SOURCE_SHA: SOURCE_SHA,
    DESTINATION_DATABASE_NAME: 'fixture-restore', DESTINATION_DATABASE_ID: DEST_ID,
  }));
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: args[2], uuid: DEST_ID }), command: args };
    if (args[0] === 'd1' && args[1] === 'execute' && args.includes('--command')) return { stdout: JSON.stringify([{ results: [] }]), command: args };
    if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'get') writeFileSync(args[args.indexOf('--file') + 1], encrypted);
    if (args[0] === 'd1' && args[1] === 'export') writeFileSync(args[args.indexOf('--output') + 1], dump);
    return { stdout: '', command: args };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: '4815162343', attempt: '1' });
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.failure));
  assert.equal(receipt.assertions[1].name, 'schema_rows_and_migration_history_match_export');
  assert.ok(calls.findIndex((args) => args[0] === 'r2') < calls.findIndex((args) => args[0] === 'd1' && args[1] === 'execute' && args.includes('--file')));
});

test('restore digest mismatch prevents import', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY;
  process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const dump = Buffer.from('CREATE TABLE recovery_baseline (id INTEGER PRIMARY KEY);');
  const encrypted = encryptBackup(dump, KEY, { environment: 'staging', sourceRepository: 'astronlabltd/devops-pkg', sourceSha: SOURCE_SHA, runId: RUN_ID, resourceId: DB_ID, resourceName: 'fixture-db' });
  const inputs = parseInputs(env('restore', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID, BACKUP_BUCKET: 'recovery-backups',
    BACKUP_OBJECT_KEY: `cloudflare-recovery/staging/astronlabltd--devops-pkg/${SOURCE_SHA}/${RUN_ID}/${DB_ID}/snapshot.enc`,
    BACKUP_RUN_ID: RUN_ID, EXPECTED_BACKUP_SHA256: 'c'.repeat(64), BACKUP_SOURCE_SHA: SOURCE_SHA,
    DESTINATION_DATABASE_NAME: 'fixture-restore', DESTINATION_DATABASE_ID: DEST_ID,
  }));
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: args[2], uuid: DEST_ID }), command: args };
    if (args[0] === 'd1' && args[1] === 'execute' && args.includes('--command')) return { stdout: JSON.stringify([{ results: [] }]), command: args };
    if (args[0] === 'r2' && args[1] === 'object' && args[2] === 'get') writeFileSync(args[args.indexOf('--file') + 1], encrypted);
    return { stdout: '', command: args };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: '4815162344', attempt: '1' });
  assert.equal(receipt.failure.code, 'BACKUP_DIGEST_MISMATCH');
  assert.equal(calls.some((args) => args[0] === 'd1' && args[1] === 'execute' && args.includes('--file')), false);
});

test('rollback confirms the explicit version and database-backed response', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('rollback', {
    WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one',
    WORKER_CHECK_URL: 'https://fixture-worker.fixture-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first',
  }));
  const oldFetch = globalThis.fetch;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN; process.env.CLOUDFLARE_API_TOKEN = 'fixture-token';
  globalThis.fetch = async (input, options) => {
    assert.equal(options.redirect, 'manual');
    const url = new URL(input);
    if (url.hostname === 'api.cloudflare.com') {
      assert.equal(options.headers.Authorization, 'Bearer fixture-token');
      return { ok: true, status: 200, redirected: false, url: url.href, text: async () => JSON.stringify({ success: true, result: { subdomain: 'fixture-account' } }) };
    }
    return { ok: true, status: 200, redirected: false, url: 'https://fixture-worker.fixture-account.workers.dev/health', text: async () => JSON.stringify({ versionLabel: 'first', database: 'connected' }) };
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken; });
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    if (args[0] === 'versions' && args[1] === 'view') return { stdout: JSON.stringify({ id: 'version-one' }), command: args };
    if (args[0] === 'deployments') return { stdout: JSON.stringify({ id: 'deployment-one', versions: [{ version_id: 'version-one', percentage: 100 }] }), command: args };
    return { stdout: '', command: args };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt.failure));
  assert.equal(receipt.activeVersionId, 'version-one');
  assert.equal(receipt.applicationCheck.database, 'connected');
  assert.ok(calls.some((args) => args[0] === 'rollback' && args[1] === 'version-one'));
});

test('rollback refuses redirects from the selected Worker health endpoint', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('rollback', {
    WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one',
    WORKER_CHECK_URL: 'https://fixture-worker.fixture-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first',
  }));
  const oldFetch = globalThis.fetch;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN; process.env.CLOUDFLARE_API_TOKEN = 'fixture-token';
  globalThis.fetch = async (input, options) => {
    assert.equal(options.redirect, 'manual');
    const url = new URL(input);
    if (url.hostname === 'api.cloudflare.com') return { ok: true, status: 200, redirected: false, url: url.href, text: async () => JSON.stringify({ success: true, result: { subdomain: 'fixture-account' } }) };
    return { ok: false, status: 302, redirected: false, url: 'https://fixture-worker.fixture-account.workers.dev/health', text: async () => '' };
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken; });
  const runner = (args) => {
    if (args[0] === 'versions' && args[1] === 'view') return { stdout: JSON.stringify({ id: 'version-one' }) };
    if (args[0] === 'deployments') return { stdout: JSON.stringify({ versions: [{ version_id: 'version-one', percentage: 100 }] }) };
    return { stdout: '' };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.failure.code, 'WORKER_CHECK_REDIRECT_REJECTED');
});

test('rollback rejects a same-name Worker endpoint from another account before mutation', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('rollback', {
    WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one',
    WORKER_CHECK_URL: 'https://fixture-worker.unrelated-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first',
  }));
  const oldToken = process.env.CLOUDFLARE_API_TOKEN; process.env.CLOUDFLARE_API_TOKEN = 'fixture-token';
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    assert.equal(options.redirect, 'manual');
    const url = new URL(input);
    assert.equal(url.pathname, '/client/v4/accounts/account-staging/workers/subdomain');
    return { ok: true, status: 200, redirected: false, url: url.href, text: async () => JSON.stringify({ success: true, result: { subdomain: 'fixture-account' } }) };
  };
  t.after(() => { globalThis.fetch = oldFetch; if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken; });
  const calls = [];
  const runner = (args) => { calls.push(args); return { stdout: JSON.stringify({ id: 'version-one' }) }; };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.failure.code, 'WORKER_CHECK_IDENTITY_MISMATCH');
  assert.equal(calls.some((args) => args[0] === 'rollback'), false);
});

test('invalid worker check inputs are rejected before any rollback can dispatch', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  for (const extra of [
    { WORKER_CHECK_URL: 'http://fixture.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first' },
    { WORKER_CHECK_URL: 'https://different-worker.example-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first' },
    { WORKER_CHECK_URL: 'https://workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first' },
    { WORKER_CHECK_URL: 'https://fixture.workers.dev/health' },
    { WORKER_CHECK_EXPECTED_LABEL: 'first' },
  ]) assert.throws(() => parseInputs(env('rollback', { WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one', ...extra })));
  assert.ok(root);
});

test('rollback requires an explicit database-backed response check', () => {
  assert.throws(() => parseInputs(env('rollback', { WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one' })), { code: 'MISSING_INPUT' });
});

test('accepts two-label workers.dev deployment hosts', () => {
  const inputs = parseInputs(env('rollback', {
    WORKER_NAME: 'dp001-recovery-worker-20261006', PREVIOUS_VERSION_ID: 'version-one',
    WORKER_CHECK_URL: 'https://dp001-recovery-worker-20261006.astronlab.workers.dev',
    WORKER_CHECK_EXPECTED_LABEL: 'first',
  }));
  assert.equal(inputs.workerCheckUrl, 'https://dp001-recovery-worker-20261006.astronlab.workers.dev');
});

test('release verifier directory is only accepted for release-index', () => {
  assert.doesNotThrow(() => parseInputs(env('migrate', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID, MIGRATIONS_DIRECTORY: 'migrations', BACKUP_BUCKET: 'recovery-backups', RELEASE_VERIFIER_DIRECTORY: '',
  })));
  assert.throws(() => parseInputs(env('migrate', {
    DATABASE_NAME: 'fixture-db', EXPECTED_DATABASE_ID: DB_ID, MIGRATIONS_DIRECTORY: 'migrations', BACKUP_BUCKET: 'recovery-backups', RELEASE_VERIFIER_DIRECTORY: '../serious-skills',
  })), { code: 'IRRELEVANT_INPUT' });
});

test('rollback rejects split or incomplete deployment traffic after refusing to infer an active version', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('rollback', { WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one', WORKER_CHECK_URL: 'https://fixture-worker.fixture-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first' }));
  const oldToken = process.env.CLOUDFLARE_API_TOKEN; process.env.CLOUDFLARE_API_TOKEN = 'fixture-token';
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (input) => { const url = new URL(input); return { ok: true, status: 200, redirected: false, url: url.href, text: async () => JSON.stringify({ success: true, result: { subdomain: 'fixture-account' } }) }; };
  t.after(() => { globalThis.fetch = oldFetch; if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken; });
  const calls = [];
  const runner = (args) => { calls.push(args); if (args[0] === 'versions') return { stdout: JSON.stringify({ id: 'version-one' }) }; if (args[0] === 'deployments') return { stdout: JSON.stringify({ versions: [{ version_id: 'version-one', percentage: 25 }, { version_id: 'version-two', percentage: 75 }] }) }; return { stdout: '' }; };
  const result = await runRecovery(inputs, { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(result.failure.code, 'ROLLBACK_VERIFICATION_FAILED');
  assert.equal(calls.some((args) => args[0] === 'rollback'), true);
});

test('rollback rejects a version that does not match the explicit Worker version ID', async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const inputs = parseInputs(env('rollback', { WORKER_NAME: 'fixture-worker', PREVIOUS_VERSION_ID: 'version-one', WORKER_CHECK_URL: 'https://fixture-worker.fixture-account.workers.dev/health', WORKER_CHECK_EXPECTED_LABEL: 'first' }));
  const calls = [];
  const runner = (args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ id: 'different-version' }), command: args };
  };
  const receipt = await runRecovery(inputs, { runner, workspace: root, runId: RUN_ID, attempt: '1' });
  assert.equal(receipt.failure.code, 'WORKER_VERSION_MISMATCH');
  assert.equal(calls.some((args) => args[0] === 'rollback'), false);
});

test('release-index verification uses real Ed25519 signatures and rejects empty, missing, tampered, conflicting, and invalidly signed objects', async () => {
  const archive = Buffer.from('signed archive');
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const manifestValue = { product: 'root-plan-lifecycle', version: '1.0.0', publishedAt: '2026-10-01T00:00:00.000Z', minimumCliVersion: '0.1.0', sha256: sha(archive), artifactId: `releases/root-plan-lifecycle/1.0.0/${sha(archive)}.zip`, artifactSize: archive.length };
  const signature = sign(null, Buffer.from(JSON.stringify(manifestValue)), FIXTURE_PRIVATE).toString('base64');
  const manifest = Buffer.from(JSON.stringify({ ...manifestValue, ed25519Signature: signature }));
  const row = {
    product: 'root-plan-lifecycle', version: '1.0.0', published_at: '2026-10-01T00:00:00.000Z', minimum_cli_version: '0.1.0',
    sha256: sha(archive), ed25519_signature: signature,
    artifact_id: `releases/root-plan-lifecycle/1.0.0/${sha(archive)}.zip`, artifact_size: archive.length,
    manifest_r2_key: `manifests/root-plan-lifecycle/1.0.0/${sha(manifest)}.json`, manifest_sha256: sha(manifest),
    immutable_at: '2026-10-01T00:00:00.000Z',
  };
  const objects = [{ key: row.manifest_r2_key, bytes: manifest }, { key: row.artifact_id, bytes: archive }];
  const verifier = fixtureReleaseVerifier;
  assert.deepEqual(await verifyReleaseIndex({ rows: [row], objects, publicKey: FIXTURE_PUBLIC, verifyReleasePublication: verifier }), {
    status: 'verified', releases: [{ product: row.product, version: row.version, manifestSha256: row.manifest_sha256, archiveSha256: row.sha256 }],
  });
  await assert.rejects(verifyReleaseIndex({ rows: [], objects: [], publicKey: FIXTURE_PUBLIC, verifyReleasePublication: verifier }), { code: 'EMPTY_RELEASE_INDEX' });
  await assert.rejects(verifyReleaseIndex({ rows: [row], objects: [], publicKey: FIXTURE_PUBLIC, verifyReleasePublication: verifier }), { code: 'MISSING_RELEASE_OBJECT' });
  await assert.rejects(verifyReleaseIndex({ rows: [row], objects: [{ key: row.manifest_r2_key, bytes: Buffer.from('tampered') }, objects[1]], publicKey: FIXTURE_PUBLIC, verifyReleasePublication: verifier }), { code: 'RELEASE_OBJECT_DIGEST_MISMATCH' });
  await assert.rejects(verifyReleaseIndex({ rows: [row], objects, publicKey: generateKeyPairSync('ed25519').publicKey, verifyReleasePublication: verifier }), { code: 'INVALID_RELEASE_SIGNATURE' });
  const unsignedRow = { ...row, ed25519_signature: Buffer.alloc(64).toString('base64') };
  await assert.rejects(verifyReleaseIndex({ rows: [unsignedRow], objects, publicKey: FIXTURE_PUBLIC, verifyReleasePublication: verifier }), { code: 'INVALID_RELEASE_SIGNATURE' });
  const backup = createReleaseIndexBackup({ rows: [row], objects });
  const restored = restoreReleaseIndexBackup(backup);
  assert.deepEqual(restored.rows, [row]);
  assert.deepEqual(restored.objects.map(({ key, bytes }) => [key, bytes]), objects.map(({ key, bytes }) => [key, bytes]));
  assert.throws(() => restoreReleaseIndexBackup(backup, [row.artifact_id]), { code: 'RELEASE_OBJECT_CONFLICT' });
});

test('release-index backup and restore use pinned verifier, encrypted R2 objects, and an empty explicit D1 destination', async (t) => {
  const root = await workspace(); t.after(() => rm(root, { recursive: true, force: true }));
  const oldKey = process.env.BACKUP_ENCRYPTION_KEY; process.env.BACKUP_ENCRYPTION_KEY = KEY.toString('base64');
  t.after(() => { if (oldKey === undefined) delete process.env.BACKUP_ENCRYPTION_KEY; else process.env.BACKUP_ENCRYPTION_KEY = oldKey; });
  const archive = Buffer.from('archive payload');
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const manifestFields = { product: 'root-plan-lifecycle', version: '1.0.0', publishedAt: '2026-10-01T00:00:00Z', minimumCliVersion: '1.0.0', sha256: sha(archive), artifactId: `releases/root-plan-lifecycle/1.0.0/${sha(archive)}.zip`, artifactSize: archive.length };
  const signature = sign(null, Buffer.from(JSON.stringify(manifestFields)), FIXTURE_PRIVATE).toString('base64');
  const manifestValue = { ...manifestFields, ed25519Signature: signature };
  const manifest = Buffer.from(`${JSON.stringify(manifestValue, null, 2)}\n`);
  const keys = { artifactId: manifestFields.artifactId, manifestR2Key: `manifests/${manifestFields.product}/${manifestFields.version}/${sha(manifest)}.json` };
  const row = { product: 'root-plan-lifecycle', version: '1.0.0', published_at: '2026-10-01T00:00:00Z', minimum_cli_version: '1.0.0', sha256: sha(archive), ed25519_signature: signature, artifact_id: keys.artifactId, artifact_size: archive.length, manifest_r2_key: keys.manifestR2Key, manifest_sha256: sha(manifest), immutable_at: '2026-10-01T00:00:00Z' };
  const inputs = (action, extra = {}) => parseInputs(env('release-index', {
    RELEASE_INDEX_ENABLED: 'true', RELEASE_INDEX_ACTION: action, RELEASE_DATABASE_NAME: 'serious-skills-db', RELEASE_DATABASE_ID: 'release-db-id',
    RELEASE_BACKUP_KEY: 'recovery/release-index.enc', RELEASE_VERIFIER_DIRECTORY: '../serious-skills',
    BACKUP_BUCKET: 'recovery-backups', ...extra,
  }));
  const trustLoader = async () => ({ verifyReleasePublication: fixtureReleaseVerifier, publicKey: FIXTURE_PUBLIC });
  let encrypted;
  const destinationObjects = new Map();
  const destinationDbRows = new Map();
  const sourceRunner = (args) => {
    if (args[0] === 'd1' && args[1] === 'info') return { stdout: JSON.stringify({ name: 'serious-skills-db', uuid: 'release-db-id' }) };
    if (args[0] === 'd1' && args[1] === 'execute') return { stdout: JSON.stringify([{ results: [row] }]) };
    if (args[0] === 'r2' && args.includes('get')) {
      const path = args[args.indexOf('--file') + 1]; const key = args[3];
      if (key === 'recovery-backups/recovery/release-index.enc' && !encrypted) { const error = new RecoveryError('SUBPROCESS_FAILED', 'hidden'); error.privateStderr = 'The specified key does not exist.'; throw error; }
      writeFileSync(path, key === 'recovery-backups/recovery/release-index.enc' ? encrypted : key.endsWith(row.manifest_r2_key) ? manifest : archive);
    }
    if (args[0] === 'r2' && args.includes('put')) encrypted = readFileSync(args[args.indexOf('--file') + 1]);
    return { stdout: '' };
  };
  const backedUp = await runRecovery(inputs('backup'), { runner: sourceRunner, workspace: root, runId: RUN_ID, attempt: '1', releaseTrustLoader: trustLoader });
  assert.equal(backedUp.status, 'succeeded', JSON.stringify(backedUp.failure));
  assert.ok(encrypted?.length);

  const restoreInputs = inputs('restore', { BACKUP_RUN_ID: RUN_ID, BACKUP_SOURCE_SHA: SOURCE_SHA, EXPECTED_BACKUP_SHA256: sha(encrypted), RELEASE_DESTINATION_BUCKET: 'release-restore', RELEASE_DESTINATION_DATABASE_NAME: 'release-restore-db', RELEASE_DESTINATION_DATABASE_ID: 'release-restore-id' });
  const restoreCalls = [];
  let failInsert = false;
  const restoreRunner = (args) => {
    restoreCalls.push(args);
    if (args[0] === 'd1' && args[1] === 'info') {
      if (args[2] === 'serious-skills-db') throw new Error('deleted source must not be queried during restore');
      return { stdout: JSON.stringify({ name: args[2], uuid: 'release-restore-id' }) };
    }
    if (failInsert && args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.startsWith('INSERT INTO releases')) throw new RecoveryError('SUBPROCESS_FAILED', 'hidden');
    if (args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.includes('sqlite_schema')) return { stdout: JSON.stringify([{ results: [] }]) };
    if (args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.startsWith('SELECT product')) return { stdout: JSON.stringify([{ results: destinationDbRows.get(args[2]) ?? [row] }]) };
    if (args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.startsWith('INSERT INTO releases')) destinationDbRows.set(args[2], [row]);
    if (args[0] === 'r2' && args.includes('get')) {
      const target = args[3]; const path = args[args.indexOf('--file') + 1];
      if (target === 'recovery-backups/recovery/release-index.enc') { writeFileSync(path, encrypted); return { stdout: '' }; }
      const key = target.slice('release-restore/'.length);
      if (!destinationObjects.has(key)) { const error = new RecoveryError('SUBPROCESS_FAILED', 'hidden'); error.privateStderr = 'The specified key does not exist.'; throw error; }
      writeFileSync(path, destinationObjects.get(key));
    }
    if (args[0] === 'r2' && args.includes('put')) destinationObjects.set(args[3].slice('release-restore/'.length), readFileSync(args[args.indexOf('--file') + 1]));
    return { stdout: '' };
  };
  destinationObjects.set(row.artifact_id, Buffer.from('existing'));
  const restored = await runRecovery(restoreInputs, { runner: restoreRunner, workspace: root, runId: '4815162343', attempt: '1', releaseTrustLoader: trustLoader });
  assert.equal(restored.failure.code, 'RELEASE_OBJECT_CONFLICT');
  assert.equal(restoreCalls.some((args) => args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.startsWith('INSERT INTO releases')), false);

  destinationObjects.clear();
  failInsert = true;
  const failedRestore = await runRecovery(restoreInputs, { runner: restoreRunner, workspace: root, runId: '4815162344', attempt: '1', releaseTrustLoader: trustLoader });
  assert.equal(failedRestore.status, 'failed');
  assert.equal(JSON.stringify(failedRestore.commands).includes('INSERT INTO releases'), false);
  assert.equal(JSON.stringify(failedRestore.commands).includes(signature), false);

  failInsert = false;
  destinationObjects.clear();
  const cleanRestore = await runRecovery(restoreInputs, { runner: restoreRunner, workspace: root, runId: '4815162345', attempt: '1', releaseTrustLoader: trustLoader });
  assert.equal(cleanRestore.status, 'succeeded', JSON.stringify(cleanRestore.failure));
  assert.ok(restoreCalls.some((args) => args[0] === 'd1' && args[1] === 'execute' && args.at(-1)?.startsWith('INSERT INTO releases')));
  assert.equal(JSON.stringify(cleanRestore.commands).includes('INSERT INTO releases'), false);
  assert.equal(JSON.stringify(cleanRestore.commands).includes(signature), false);
  assert.equal(restoreCalls.some((args) => args[0] === 'd1' && args[1] === 'info' && args[2] === 'serious-skills-db'), false);
  assert.equal(restoreCalls.filter((args) => args[0] === 'r2' && args.includes('get')).length, 11, 'the conflicted and failed attempts stop after bundle download and probes; the clean attempt also re-reads both restored objects');
});
