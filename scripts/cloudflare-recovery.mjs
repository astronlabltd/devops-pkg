#!/usr/bin/env node
import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes, verify as verifySignature } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const FORMAT = 'devops-cloudflare-backup/v1';
const RECEIPT_FORMAT = 'devops-cloudflare-recovery-receipt/v1';
const WRANGLER = ['--yes', '--package=wrangler@4.128.0', 'wrangler'];
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const FULL_SHA = /^[a-f0-9]{40}$/;

export class RecoveryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new RecoveryError(code, message); };
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function parseInputs(env) {
  const inputs = {
    operation: env.OPERATION,
    environment: env.DEPLOYMENT_ENVIRONMENT,
    sourceRepository: env.SOURCE_REPOSITORY,
    sourceSha: env.SOURCE_SHA,
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    dbName: env.DATABASE_NAME,
    expectedDbId: env.EXPECTED_DATABASE_ID,
    migrationsDirectory: env.MIGRATIONS_DIRECTORY,
    backupBucket: env.BACKUP_BUCKET,
    backupKey: env.BACKUP_OBJECT_KEY,
    backupRunId: env.BACKUP_RUN_ID,
    backupDigest: env.EXPECTED_BACKUP_SHA256,
    backupSourceSha: env.BACKUP_SOURCE_SHA,
    destinationName: env.DESTINATION_DATABASE_NAME,
    destinationId: env.DESTINATION_DATABASE_ID,
    workerName: env.WORKER_NAME,
    previousVersionId: env.PREVIOUS_VERSION_ID,
    workerCheckUrl: env.WORKER_CHECK_URL,
    workerCheckExpectedLabel: env.WORKER_CHECK_EXPECTED_LABEL,
    releaseIndexEnabled: env.RELEASE_INDEX_ENABLED === 'true',
    releaseIndexAction: env.RELEASE_INDEX_ACTION,
    releaseDbName: env.RELEASE_DATABASE_NAME,
    releaseDbId: env.RELEASE_DATABASE_ID,
    releaseDestinationDbName: env.RELEASE_DESTINATION_DATABASE_NAME,
    releaseDestinationDbId: env.RELEASE_DESTINATION_DATABASE_ID,
    releaseBackupKey: env.RELEASE_BACKUP_KEY,
    releaseDestinationBucket: env.RELEASE_DESTINATION_BUCKET,
    releaseVerifierDirectory: env.RELEASE_VERIFIER_DIRECTORY,
    receiptPath: env.RECEIPT_PATH || 'recovery-receipt.json',
  };
  const allowed = new Set(['migrate', 'restore', 'rollback', 'release-index']);
  if (!allowed.has(inputs.operation)) fail('INVALID_OPERATION', 'Operation must be migrate, restore, or rollback.');
  if (!['staging', 'production'].includes(inputs.environment)) fail('INVALID_ENVIRONMENT', 'Deployment environment is invalid.');
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(inputs.sourceRepository ?? '')) fail('INVALID_SOURCE_REPOSITORY', 'Source repository must be an owner/name identity.');
  if (inputs.environment === 'production' && env.ALLOW_PRODUCTION !== 'true') fail('PRODUCTION_DISABLED', 'Production recovery requires an explicit protected-workflow opt-in.');
  if (!FULL_SHA.test(inputs.sourceSha ?? '')) fail('INVALID_SOURCE_SHA', 'Source SHA must be a full lowercase commit SHA.');
  if (!SAFE_ID.test(inputs.accountId ?? '')) fail('INVALID_ACCOUNT_ID', 'Cloudflare account identity is invalid.');
  if (inputs.backupBucket && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(inputs.backupBucket)) fail('INVALID_BACKUP_BUCKET', 'Backup bucket name is invalid.');
  if (inputs.releaseDestinationBucket && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(inputs.releaseDestinationBucket)) fail('INVALID_BACKUP_BUCKET', 'Release destination bucket name is invalid.');
  if (inputs.receiptPath.includes('\0') || isAbsolute(inputs.receiptPath) || inputs.receiptPath.split(/[\\/]/).includes('..')) fail('INVALID_RECEIPT_PATH', 'Receipt path must stay inside the workspace.');

  const groups = {
    migrate: ['dbName', 'expectedDbId', 'migrationsDirectory', 'backupBucket'],
    restore: ['dbName', 'expectedDbId', 'backupBucket', 'backupKey', 'backupRunId', 'backupDigest', 'backupSourceSha', 'destinationName', 'destinationId'],
    rollback: ['workerName', 'previousVersionId', 'workerCheckUrl', 'workerCheckExpectedLabel'],
    'release-index': ['backupBucket', 'releaseIndexEnabled', 'releaseIndexAction', 'releaseBackupKey', 'releaseVerifierDirectory', 'releaseDbName', 'releaseDbId'],
  };
  const required = new Set(groups[inputs.operation]);
  if (inputs.operation === 'release-index' && inputs.releaseIndexAction === 'restore') {
    required.add('releaseDestinationBucket');
    required.add('releaseDestinationDbName');
    required.add('releaseDestinationDbId');
    required.add('backupRunId');
    required.add('backupSourceSha');
    required.add('backupDigest');
  }
  for (const field of required) if (!inputs[field]) fail('MISSING_INPUT', `${field} is required for ${inputs.operation}.`);
  if (inputs.migrationsDirectory && (isAbsolute(inputs.migrationsDirectory) || inputs.migrationsDirectory.split(/[\\/]/).includes('..'))) fail('PATH_ESCAPE', 'Migration path must stay inside the immutable source checkout.');
  const all = new Set(Object.keys(inputs).filter((field) => !['operation', 'environment', 'sourceRepository', 'sourceSha', 'accountId', 'receiptPath', 'workerCheckUrl', 'workerCheckExpectedLabel', 'releaseIndexEnabled', 'releaseIndexAction', 'releaseVerifierDirectory'].includes(field)));
  for (const field of all) if (inputs[field] && !required.has(field)) fail('IRRELEVANT_INPUT', `${field} is not accepted for ${inputs.operation}.`);
  if ((inputs.workerCheckUrl || inputs.workerCheckExpectedLabel) && inputs.operation !== 'rollback') fail('IRRELEVANT_INPUT', 'Worker check fields are only accepted for rollback.');
  if (inputs.workerCheckExpectedLabel && !/^[A-Za-z0-9_-]{1,64}$/.test(inputs.workerCheckExpectedLabel)) fail('INVALID_WORKER_CHECK_LABEL', 'Worker check label is invalid.');
  if (inputs.operation === 'rollback') {
    if (Boolean(inputs.workerCheckUrl) !== Boolean(inputs.workerCheckExpectedLabel)) fail('INVALID_WORKER_CHECK_PAIR', 'Worker check URL and expected label must be supplied together.');
    if (inputs.workerCheckUrl) {
      let url;
      try { url = new URL(inputs.workerCheckUrl); } catch { fail('INVALID_WORKER_CHECK_URL', 'Worker check URL is invalid.'); }
      if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/i.test(url.hostname)) fail('INVALID_WORKER_CHECK_URL', 'Worker check URL must be HTTPS on a workers.dev account subdomain without credentials, port, query, or fragment.');
      if (url.hostname.toLowerCase().split('.')[0] !== inputs.workerName) fail('WORKER_CHECK_IDENTITY_MISMATCH', 'Worker check hostname does not identify the selected Worker.');
    }
  }
  if (inputs.operation === 'release-index') {
    if (env.RELEASE_INDEX_ENABLED !== 'true') fail('RELEASE_INDEX_DISABLED', 'Release-index recovery requires explicit opt-in.');
    if (!['backup', 'restore'].includes(inputs.releaseIndexAction)) fail('INVALID_RELEASE_ACTION', 'Release-index action must be backup or restore.');
    if (!inputs.releaseVerifierDirectory) fail('MISSING_RELEASE_TRUST', 'Pinned Serious Skills verifier checkout is required.');
    if (inputs.releaseIndexAction === 'restore' && (inputs.releaseDbName === inputs.releaseDestinationDbName || inputs.releaseDbId === inputs.releaseDestinationDbId)) fail('CONFLICTING_IDENTITIES', 'Release source and destination databases must be distinct.');
    if (inputs.releaseIndexAction === 'restore' && (!inputs.backupRunId || !inputs.backupSourceSha)) fail('MISSING_INPUT', 'Backup run ID and source SHA are required for release-index restore provenance.');
    if (inputs.releaseIndexAction === 'restore' && (!SAFE_ID.test(inputs.backupRunId) || !FULL_SHA.test(inputs.backupSourceSha) || !SHA256.test(inputs.backupDigest))) fail('INVALID_BACKUP_PROVENANCE', 'Release-index backup provenance is invalid.');
    if (inputs.releaseIndexAction === 'restore' && !inputs.releaseDestinationBucket) fail('MISSING_INPUT', 'A separate release destination bucket is required for restore.');
    if (inputs.releaseIndexAction === 'restore' && (!inputs.releaseDestinationDbName || !inputs.releaseDestinationDbId)) fail('MISSING_INPUT', 'An explicit empty release destination D1 database is required for restore.');
    if (inputs.releaseIndexAction === 'restore' && inputs.releaseDestinationBucket === inputs.backupBucket) fail('CONFLICTING_IDENTITIES', 'Release-index restore destination must be a separate bucket.');
    for (const key of [inputs.releaseBackupKey]) {
      if (key && (!/^[A-Za-z0-9._/-]+$/.test(key) || key.startsWith('/') || key.split('/').includes('..'))) fail('INVALID_RELEASE_OBJECT_KEY', 'Release object key is invalid.');
    }
    if (inputs.releaseIndexAction === 'restore' && (!SHA256.test(inputs.backupDigest ?? '') || !inputs.backupRunId || !inputs.backupSourceSha)) fail('INVALID_BACKUP_PROVENANCE', 'Release-index restore requires a valid backup digest and provenance.');
  } else if (inputs.releaseIndexEnabled || inputs.releaseIndexAction || inputs.releaseBackupKey || inputs.releaseDestinationBucket || inputs.releaseVerifierDirectory || inputs.releaseDbName || inputs.releaseDbId || inputs.releaseDestinationDbName || inputs.releaseDestinationDbId) {
    fail('IRRELEVANT_INPUT', 'Release-index inputs are only accepted for release-index recovery.');
  }
  for (const field of ['dbName', 'destinationName', 'workerName', 'releaseDbName', 'releaseDestinationDbName']) if (inputs[field] && !SAFE_NAME.test(inputs[field])) fail('INVALID_RESOURCE_NAME', `${field} is invalid.`);
  for (const field of ['expectedDbId', 'destinationId', 'backupRunId', 'previousVersionId', 'releaseDbId', 'releaseDestinationDbId']) if (inputs[field] && !SAFE_ID.test(inputs[field])) fail('INVALID_RESOURCE_ID', `${field} is invalid.`);
  if (inputs.operation === 'restore') {
    if (!SHA256.test(inputs.backupDigest) || !FULL_SHA.test(inputs.backupSourceSha)) fail('INVALID_BACKUP_PROVENANCE', 'Backup digest or source SHA is invalid.');
    if (inputs.dbName === inputs.destinationName || inputs.expectedDbId === inputs.destinationId) fail('CONFLICTING_IDENTITIES', 'Restore source and destination must be different databases.');
    const sourceSegment = inputs.sourceRepository.replace('/', '--');
    const expectedPrefix = `cloudflare-recovery/${inputs.environment}/${sourceSegment}/${inputs.backupSourceSha}/${inputs.backupRunId}/`;
    if (!inputs.backupKey.startsWith(expectedPrefix) || inputs.backupKey.includes('..') || inputs.backupKey.startsWith('/')) fail('INVALID_BACKUP_KEY', 'Backup object key does not match its declared environment, source, and run.');
  }
  return inputs;
}

export async function checkedPath(root, inputPath) {
  if (!inputPath || isAbsolute(inputPath) || inputPath.split(/[\\/]/).includes('..')) fail('PATH_ESCAPE', 'Migration path must stay inside the immutable source checkout.');
  const realRoot = await realpath(root);
  const candidate = await realpath(resolve(realRoot, inputPath));
  const rel = relative(realRoot, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) fail('PATH_ESCAPE', 'Migration path must stay inside the immutable source checkout.');
  if (!(await stat(candidate)).isDirectory()) fail('INVALID_MIGRATIONS_DIRECTORY', 'Migration path must be a directory.');
  return { absolute: candidate, relative: rel.split(sep).join('/') };
}

export function encryptBackup(plaintext, keyBytes, metadata, nonce = randomBytes(12)) {
  if (!Buffer.isBuffer(keyBytes) || keyBytes.length !== 32) fail('INVALID_ENCRYPTION_KEY', 'Backup encryption key must decode to 32 bytes.');
  const body = Buffer.from(JSON.stringify({ format: FORMAT, ...metadata, plaintextSha256: digest(plaintext), payload: plaintext.toString('base64') }));
  const cipher = createCipheriv('aes-256-gcm', keyBytes, nonce);
  cipher.setAAD(Buffer.from(`${FORMAT}:${metadata.environment}:${metadata.sourceRepository}:${metadata.sourceSha}:${metadata.runId}:${metadata.resourceId}`));
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.from(JSON.stringify({
    format: FORMAT,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }));
}

export function decryptBackup(envelopeBytes, keyBytes, expected) {
  let envelope;
  try { envelope = JSON.parse(envelopeBytes.toString('utf8')); } catch { fail('CORRUPT_BACKUP', 'Backup envelope is not valid JSON.'); }
  if (envelope.format !== FORMAT) fail('CORRUPT_BACKUP', 'Backup format is unsupported.');
  const decipher = createDecipheriv('aes-256-gcm', keyBytes, Buffer.from(envelope.nonce, 'base64'));
  decipher.setAAD(Buffer.from(`${FORMAT}:${expected.environment}:${expected.sourceRepository}:${expected.sourceSha}:${expected.runId}:${expected.resourceId}`));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  let body;
  try { body = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]); } catch { fail('BACKUP_AUTHENTICATION_FAILED', 'Backup authentication failed.'); }
  let metadata;
  try { metadata = JSON.parse(body.toString('utf8')); } catch { fail('CORRUPT_BACKUP', 'Authenticated backup metadata is invalid.'); }
  for (const field of ['environment', 'sourceRepository', 'sourceSha', 'runId', 'resourceId', 'resourceName']) {
    if (metadata[field] !== expected[field]) fail('BACKUP_PROVENANCE_MISMATCH', `Backup ${field} does not match the requested resource.`);
  }
  const plaintext = Buffer.from(metadata.payload, 'base64');
  if (!plaintext.length || digest(plaintext) !== metadata.plaintextSha256) fail('CORRUPT_BACKUP', 'Backup payload digest is invalid.');
  return { metadata, plaintext };
}

export function resolveWorkflowCheckoutInputs({ workflowRepository, workflowSha, callerSha }) {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/i.test(workflowRepository ?? '') || !FULL_SHA.test(workflowSha ?? '') || !FULL_SHA.test(callerSha ?? '')) fail('INVALID_WORKFLOW_PROVENANCE', 'Workflow repository and commit identities must be valid.');
  return { repository: workflowRepository, ref: workflowSha, expectedHelperSha: workflowSha, callerSha };
}

function privateRunner() {
  return (args, options = {}) => {
    const result = spawnSync('npx', [...WRANGLER, ...args], {
      cwd: options.cwd,
      env: { ...process.env },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
      input: options.input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (result.error || result.status !== 0) {
      const failure = new RecoveryError('SUBPROCESS_FAILED', 'A Cloudflare command failed; raw subprocess output was withheld.');
      failure.privateStdout = result.stdout ?? '';
      failure.privateStderr = result.stderr ?? '';
      failure.exitStatus = result.status;
      throw failure;
    }
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', command: ['npx', ...WRANGLER, ...args] };
  };
}

function parseJsonPrivate(output, label) {
  try { return JSON.parse(output); } catch { fail('INVALID_CLOUDFLARE_RESPONSE', `${label} returned invalid JSON.`); }
}

function objectIsMissing(error) {
  if (!(error instanceof RecoveryError) || error.code !== 'SUBPROCESS_FAILED') return false;
  const privateOutput = `${error.privateStdout ?? ''}\n${error.privateStderr ?? ''}`;
  return /The specified key does not exist|NoSuchKey|object does not exist|404 Not Found/i.test(privateOutput);
}

function objectExists(runner, bucket, key, tempDir, probeName, cwd) {
  const probePath = resolve(tempDir, probeName);
  try {
    runner(['r2', 'object', 'get', `${bucket}/${key}`, '--file', probePath, '--remote'], { cwd });
    return true;
  } catch (error) {
    if (objectIsMissing(error)) return false;
    throw error;
  }
}

async function trustedWorkerHostname(accountId, workerName) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) fail('CLOUDFLARE_AUTH_REQUIRED', 'Cloudflare API token is required to verify Worker identity.');
  let response;
  try {
    response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/subdomain`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    fail('WORKER_IDENTITY_LOOKUP_FAILED', 'Cloudflare account Worker subdomain could not be verified.');
  }
  if (response.redirected || (response.status >= 300 && response.status < 400) || (response.url && new URL(response.url).hostname !== 'api.cloudflare.com')) {
    fail('WORKER_IDENTITY_LOOKUP_FAILED', 'Cloudflare account Worker subdomain lookup redirected unexpectedly.');
  }
  let payload;
  try { payload = JSON.parse(await response.text()); } catch { fail('WORKER_IDENTITY_LOOKUP_FAILED', 'Cloudflare account Worker subdomain response was invalid.'); }
  const subdomain = payload?.result?.subdomain;
  if (!response.ok || payload.success !== true || typeof subdomain !== 'string' || subdomain.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(subdomain)) {
    fail('WORKER_IDENTITY_LOOKUP_FAILED', 'Cloudflare account Worker subdomain could not be verified.');
  }
  return `${workerName}.${subdomain.toLowerCase()}.workers.dev`;
}

function verifyDatabaseIdentity(runner, name, expectedId, cwd) {
  const result = runner(['d1', 'info', name, '--json'], { cwd });
  const info = parseJsonPrivate(result.stdout, 'D1 info');
  const actualName = info.name ?? info.database?.name;
  const actualId = info.uuid ?? info.id ?? info.database?.uuid ?? info.database?.id;
  if (actualName !== name || actualId !== expectedId) fail('DATABASE_IDENTITY_MISMATCH', 'D1 name and expected database ID did not match Cloudflare.');
  return { name, id: actualId };
}

function wrapReceipt(context, result) {
  return { schema: RECEIPT_FORMAT, ...context, ...result, generatedAt: new Date().toISOString() };
}

function receiptCommand(args, tempDir, workspace) {
  const safe = [...args];
  for (let i = 0; i < safe.length; i++) {
    if (typeof safe[i] !== 'string') continue;
    if (tempDir && (safe[i] === tempDir || safe[i].startsWith(`${tempDir}${sep}`))) safe[i] = '<PRIVATE_TMP_FILE>';
    else if (workspace && safe[i].startsWith(resolve(workspace, '.devops-recovery-'))) safe[i] = '<PRIVATE_EPHEMERAL_CONFIG>';
  }
  const commandIndex = safe.indexOf('--command');
  if (commandIndex >= 0 && commandIndex + 1 < safe.length) safe[commandIndex + 1] = '[redacted SQL]';
  return safe;
}

async function writeReceipt(path, receipt) {
  const target = resolve(process.cwd(), path);
  await writeFile(target, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
}

function authKey() {
  const encoded = process.env.BACKUP_ENCRYPTION_KEY;
  if (!encoded) fail('MISSING_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION_KEY is required.');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) fail('INVALID_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION_KEY must be base64 for exactly 32 bytes.');
  return key;
}

async function exportDatabase(runner, name, cwd, path) {
  const command = runner(['d1', 'export', name, '--remote', '--output', path, '--skip-confirmation'], { cwd });
  const dump = await readFile(path);
  validateSnapshot(dump);
  return { dump, command: command.command };
}

export function validateSnapshot(buffer) {
  const sql = Buffer.from(buffer).toString('utf8');
  if (!sql.trim()) fail('EMPTY_EXPORT', 'D1 export was empty.');
  const statements = splitSqlStatements(sql);
  if (!statements.length || statements.some((statement) => !statement.trim())) fail('INVALID_EXPORT', 'D1 export contains malformed statement boundaries.');
  if (!statements.some((statement) => /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(statement))) fail('INVALID_EXPORT', 'D1 export contains no recoverable table schema.');
  const tables = new Set();
  const schemaTables = { main: new Set(), temp: new Set() };
  const autoincrementSchemas = new Set();
  const identifier = '(?:\'(?:\'\'|[^\'])*\'|"(?:""|[^"])*"|`(?:``|[^`])*`|\\[[^\\]]*\\]|[\\w$\\u0080-\\uFFFF-]+)';
  const tableName = (value) => value[0] === '"' ? value.slice(1, -1).replace(/""/g, '"')
    : value[0] === "'" ? value.slice(1, -1).replace(/''/g, "'")
    : value[0] === '`' ? value.slice(1, -1).replace(/``/g, '`')
      : value[0] === '[' ? value.slice(1, -1) : value;
  const qualified = `(${identifier})(?:\\s*\\.\\s*(${identifier}))?`;
  const createTable = new RegExp(`^\\s*CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${qualified}`, 'i');
  const insertInto = new RegExp(`^\\s*(?:INSERT(?:\\s+OR\\s+\\w+)?|REPLACE)\\s+INTO\\s+${qualified}(?=[\\s(;/-]|$)`, 'i');
  const identifierKey = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const objectName = (schema, table) => {
    if (table === undefined) return { schema: null, name: tableName(schema) };
    const qualifier = identifierKey(tableName(schema));
    return qualifier === 'main' || qualifier === 'temp' ? { schema: qualifier, name: tableName(table) } : null;
  };
  // SQLite treats comments as whitespace; quoted text is preserved so identifiers still decode.
  const stripComments = (statement) => statement.replace(/('(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\])|--[^\n]*|\/\*[\s\S]*?\*\//g, (match, quoted) => quoted ?? ' ');
  const parsed = statements.map((statement) => {
    const code = stripComments(statement);
    return { code, unquoted: code.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g, ' _Q_ ') };
  });
  for (const { code, unquoted } of parsed) {
    const create = code.match(createTable);
    if (create) {
      const target = objectName(create[1], create[2]);
      if (target === null) fail('INVALID_EXPORT', 'D1 export contains no recoverable table schema.');
      const schema = target.schema ?? (/^\s*CREATE\s+TEMP(?:ORARY)?\s/i.test(code) ? 'temp' : 'main');
      schemaTables[schema].add(identifierKey(target.name));
      tables.add(schema === 'temp' ? `temp.${target.name}` : target.name);
      const primaryKey = /(?<![\w$\u0080-\uFFFF])PRIMARY\s+KEY(?:(?:\s+(?:ASC|DESC))?(?:\s+ON\s+CONFLICT\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE))?\s+AUTOINCREMENT(?![\w$\u0080-\uFFFF])|\s*\(\s*(?:\(*\s*[\w$\u0080-\uFFFF]+\s*\)*(?:\s+COLLATE\s+[\w$\u0080-\uFFFF]+)?(?:\s+(?:ASC|DESC))?\s+)?AUTOINCREMENT\s*\))/i;
      const sqlitePrimaryKey = new RegExp(primaryKey.source.replaceAll('\\s', '[\\x09-\\x0d\\x20]'), 'i');
      // A BOM starts a whitespace token, but an identifier can consume it internally.
      const constraints = unquoted.slice(unquoted.indexOf('(') + 1)
        .replace(/\uFEFF|[\w$\u0080-\uFFFF]+/g, (token) => token === '\uFEFF' ? ' ' : token);
      if (sqlitePrimaryKey.test(constraints)) autoincrementSchemas.add(schema);
    }
  }
  for (const { code } of parsed) {
    const insert = code.match(insertInto);
    if (!insert) {
      if (/^\s*(?:INSERT|REPLACE)\b/i.test(code)) fail('INVALID_EXPORT', 'D1 export contains rows without a corresponding table schema.');
      continue;
    }
    const target = objectName(insert[1], insert[2]);
    if (target === null) fail('INVALID_EXPORT', 'D1 export contains rows without a corresponding table schema.');
    const name = identifierKey(target.name);
    const sequence = name === 'sqlite_sequence';
    const schema = target.schema ?? ((schemaTables.temp.has(name) || (sequence && autoincrementSchemas.has('temp'))) ? 'temp' : 'main');
    if (sequence ? !autoincrementSchemas.has(schema) : !schemaTables[schema].has(name)) fail('INVALID_EXPORT', 'D1 export contains rows without a corresponding table schema.');
  }
  return { statements: statements.length, tables: [...tables] };
}

function splitSqlStatements(sql) {
  const statements = [];
  let start = 0; let quote = ''; let lineComment = false; let blockComment = false; let parens = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]; const next = sql[i + 1];
    if (lineComment) { if (ch === '\n') lineComment = false; continue; }
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (quote) { if (ch === quote) { if (next === quote) i++; else quote = ''; } continue; }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parens++;
    if (ch === ')' && --parens < 0) fail('INVALID_EXPORT', 'D1 export contains unbalanced SQL parentheses.');
    if (ch === ';') {
      if (parens !== 0) fail('INVALID_EXPORT', 'D1 export contains unbalanced SQL parentheses.');
      statements.push(sql.slice(start, i + 1)); start = i + 1;
    }
  }
  if (quote || blockComment || parens !== 0) fail('INVALID_EXPORT', 'D1 export contains an unterminated quote, comment, or SQL parenthesis.');
  if (sql.slice(start).trim()) fail('INVALID_EXPORT', 'D1 export contains an unterminated SQL statement.');
  return statements.filter((statement) => statement.trim());
}

async function persistBackup(runner, dump, inputs, database, runId, cwd, tempDir) {
  const keyBytes = authKey();
  const metadata = {
    format: FORMAT,
    environment: inputs.environment,
    sourceRepository: inputs.sourceRepository,
    sourceSha: inputs.sourceSha,
    runId,
    resourceId: database.id,
    resourceName: database.name,
  };
  const encrypted = encryptBackup(dump, keyBytes, metadata);
  const backupObjectKey = `cloudflare-recovery/${inputs.environment}/${inputs.sourceRepository.replace('/', '--')}/${inputs.sourceSha}/${runId}/${database.id}/${randomBytes(12).toString('hex')}.enc`;
  const local = resolve(tempDir, 'backup.enc');
  await writeFile(local, encrypted, { mode: 0o600, flag: 'wx' });
  const upload = runner(['r2', 'object', 'put', `${inputs.backupBucket}/${backupObjectKey}`, '--file', local, '--remote', '--content-type', 'application/octet-stream'], { cwd });
  const verifyPath = resolve(tempDir, 'backup-verify.enc');
  const verification = runner(['r2', 'object', 'get', `${inputs.backupBucket}/${backupObjectKey}`, '--file', verifyPath, '--remote'], { cwd });
  const persisted = await readFile(verifyPath);
  const backupSha256 = digest(encrypted);
  if (digest(persisted) !== backupSha256) fail('BACKUP_PERSISTENCE_FAILED', 'Encrypted backup did not match after persistence.');
  const verified = decryptBackup(persisted, keyBytes, {
    environment: inputs.environment,
    sourceRepository: inputs.sourceRepository,
    sourceSha: inputs.sourceSha,
    runId,
    resourceId: database.id,
    resourceName: database.name,
  });
  if (!verified.plaintext.equals(dump)) fail('BACKUP_PERSISTENCE_FAILED', 'Persisted backup failed authenticated round-trip verification.');
  return { backupObjectKey, backupSha256, uploadCommand: receiptCommand(upload.command, tempDir, cwd), verificationCommand: receiptCommand(verification.command, tempDir, cwd), encryption: 'AES-256-GCM' };
}

export async function runRecovery(inputs, { runner = privateRunner(), workspace = process.cwd(), runId = process.env.GITHUB_RUN_ID, attempt = process.env.GITHUB_RUN_ATTEMPT, releaseTrustLoader = loadReleaseTrust } = {}) {
  const tempDir = await mkdtemp(resolve(tmpdir(), 'cf-recovery-'));
  const cwd = await realpath(workspace);
  const started = new Date().toISOString();
  const commands = [];
  const rawRunner = runner;
  runner = (args, options) => {
    const command = ['npx', ...WRANGLER, ...args];
    commands.push(receiptCommand(command, tempDir, cwd));
    try { return rawRunner(args, options); } catch (error) {
      if (error instanceof RecoveryError) error.command ??= command;
      throw error;
    }
  };
  const assertions = [];
  let resource;
  let backup;
  try {
    if (!runId || !SAFE_ID.test(runId)) fail('MISSING_RUN_ID', 'A GitHub run ID is required for provenance.');
    if (!attempt || !/^\d+$/.test(attempt)) fail('MISSING_RUN_ATTEMPT', 'A GitHub run attempt is required for provenance.');
    if (inputs.operation === 'release-index') {
      const { verifyReleasePublication, publicKey } = await releaseTrustLoader(inputs.releaseVerifierDirectory, cwd);
      const source = inputs.releaseIndexAction === 'backup'
        ? verifyDatabaseIdentity(runner, inputs.releaseDbName, inputs.releaseDbId, cwd)
        : { name: inputs.releaseDbName, id: inputs.releaseDbId };
      let rows; let objects;
      if (inputs.releaseIndexAction === 'backup') {
        const selected = runner(['d1', 'execute', inputs.releaseDbName, '--remote', '--json', '--command', 'SELECT product, version, published_at, minimum_cli_version, sha256, ed25519_signature, artifact_id, artifact_size, manifest_r2_key, manifest_sha256, immutable_at FROM releases ORDER BY product, version'], { cwd });
        const parsed = parseJsonPrivate(selected.stdout, 'Release index query');
        rows = extractQueryRows(parsed);
        if (!rows.length) fail('EMPTY_RELEASE_INDEX', 'Release index contains no signed releases.');
        objects = await downloadReleaseObjects(runner, inputs.backupBucket, rows, tempDir, cwd);
        const verification = await verifyReleaseIndex({ rows, objects, publicKey, verifyReleasePublication });
        const payload = createReleaseIndexBackup({ rows, objects });
        const encrypted = encryptBackup(payload, authKey(), { environment: inputs.environment, sourceRepository: inputs.sourceRepository, sourceSha: inputs.sourceSha, runId, resourceId: source.id, resourceName: source.name });
        const objectKey = inputs.releaseBackupKey;
        if (objectExists(runner, inputs.backupBucket, objectKey, tempDir, 'release-backup-probe', cwd)) fail('BACKUP_OBJECT_CONFLICT', 'Release-index backup key already exists.');
        const path = resolve(tempDir, 'release-index.enc'); await writeFile(path, encrypted, { mode: 0o600, flag: 'wx' });
        runner(['r2', 'object', 'put', `${inputs.backupBucket}/${objectKey}`, '--file', path, '--remote', '--content-type', 'application/octet-stream'], { cwd });
        const checkPath = resolve(tempDir, 'release-index-verify.enc');
        runner(['r2', 'object', 'get', `${inputs.backupBucket}/${objectKey}`, '--file', checkPath, '--remote'], { cwd });
        if (!(await readFile(checkPath)).equals(encrypted)) fail('BACKUP_PERSISTENCE_FAILED', 'Encrypted release-index backup did not persist exactly.');
        backup = { objectKey, sha256: digest(encrypted), encryption: 'AES-256-GCM', releaseCount: rows.length };
        assertions.push({ name: 'nonempty_release_rows_and_referenced_signed_objects_verified', passed: true, releaseCount: verification.releases.length });
      } else {
        const destination = verifyDatabaseIdentity(runner, inputs.releaseDestinationDbName, inputs.releaseDestinationDbId, cwd);
        const empty = runner(['d1', 'execute', destination.name, '--remote', '--json', '--command', "SELECT name FROM sqlite_schema WHERE type='table'"], { cwd });
        const tables = extractQueryRows(parseJsonPrivate(empty.stdout, 'Release destination emptiness check'));
        if (tables.some(({ name }) => typeof name === 'string' && !/^sqlite_[A-Za-z0-9_]+$/.test(name) && !/^_cf_[A-Za-z0-9_]+$/.test(name))) fail('DESTINATION_NOT_EMPTY', 'Release destination contains application tables.');
        const objectPath = resolve(tempDir, 'release-index.enc');
        runner(['r2', 'object', 'get', `${inputs.backupBucket}/${inputs.releaseBackupKey}`, '--file', objectPath, '--remote'], { cwd });
        const encrypted = await readFile(objectPath);
        if (digest(encrypted) !== inputs.backupDigest) fail('BACKUP_DIGEST_MISMATCH', 'Encrypted release-index backup digest does not match the declared value.');
        const decrypted = decryptBackup(encrypted, authKey(), { environment: inputs.environment, sourceRepository: inputs.sourceRepository, sourceSha: inputs.backupSourceSha, runId: inputs.backupRunId, resourceId: inputs.releaseDbId, resourceName: inputs.releaseDbName });
        ({ rows, objects } = restoreReleaseIndexBackup(decrypted.plaintext));
        const verification = await verifyReleaseIndex({ rows, objects, publicKey, verifyReleasePublication });
        const keys = objects.map(({ key }) => key);
        if (new Set(keys).size !== keys.length) fail('CORRUPT_RELEASE_BACKUP', 'Release backup contains duplicate object keys.');
        const decoded = restoreReleaseIndexBackup(decrypted.plaintext);
        const existing = [];
        for (let i = 0; i < decoded.objects.length; i++) {
          if (objectExists(runner, inputs.releaseDestinationBucket, decoded.objects[i].key, tempDir, `release-dest-probe-${i}`, cwd)) existing.push(decoded.objects[i].key);
        }
        ({ rows, objects } = restoreReleaseIndexBackup(decrypted.plaintext, existing));
        for (let i = 0; i < objects.length; i++) {
          const item = objects[i]; const path = resolve(tempDir, `release-restore-${i}`);
          await writeFile(path, item.bytes, { mode: 0o600, flag: 'wx' });
          runner(['r2', 'object', 'put', `${inputs.releaseDestinationBucket}/${item.key}`, '--file', path, '--remote', '--content-type', item.key === rows.find((row) => row.manifest_r2_key === item.key)?.manifest_r2_key ? 'application/json' : 'application/octet-stream'], { cwd });
        }
        const releaseColumns = ['product', 'version', 'published_at', 'minimum_cli_version', 'sha256', 'ed25519_signature', 'artifact_id', 'artifact_size', 'manifest_r2_key', 'manifest_sha256', 'immutable_at'];
        const createTableStatement = [
          'CREATE TABLE releases (',
          ...releaseColumns.filter((column) => column !== 'artifact_size').map((column) => `${column} TEXT NOT NULL,`),
          'artifact_size INTEGER NOT NULL,',
          'PRIMARY KEY (product, version));',
          'CREATE UNIQUE INDEX releases_manifest_r2_key ON releases (manifest_r2_key);',
        ].join(' ');
        runner(['d1', 'execute', destination.name, '--remote', '--command', createTableStatement], { cwd });
        for (const row of rows) {
          const values = releaseColumns.map((name) => row[name]);
          const statement = `INSERT INTO releases (${releaseColumns.join(', ')}) VALUES (${values.map(sqlLiteral).join(', ')})`;
          runner(['d1', 'execute', destination.name, '--remote', '--command', statement], { cwd });
        }
        const after = extractQueryRows(parseJsonPrivate(runner(['d1', 'execute', destination.name, '--remote', '--json', '--command', 'SELECT product, version, published_at, minimum_cli_version, sha256, ed25519_signature, artifact_id, artifact_size, manifest_r2_key, manifest_sha256, immutable_at FROM releases ORDER BY product, version'], { cwd }).stdout, 'Restored release index verification'));
        if (JSON.stringify(after) !== JSON.stringify(rows)) fail('RESTORE_VERIFICATION_FAILED', 'Restored release rows did not match the verified backup.');
        const restoredObjects = await downloadReleaseObjects(runner, inputs.releaseDestinationBucket, after, tempDir, cwd);
        const restoredVerification = await verifyReleaseIndex({ rows: after, objects: restoredObjects, publicKey, verifyReleasePublication });
        if (restoredVerification.releases.length !== verification.releases.length || restoredObjects.some((object, index) => object.key !== objects[index].key || !object.bytes.equals(objects[index].bytes))) fail('RESTORE_VERIFICATION_FAILED', 'Restored release objects did not match the signed backup.');
        backup = { objectKey: inputs.releaseBackupKey, sha256: digest(encrypted), releaseCount: rows.length, restoredObjects: objects.length };
        assertions.push({ name: 'empty_destination_rows_and_signed_objects_restored_and_verified', passed: true, releaseCount: verification.releases.length });
      }
      return wrapReceipt({ operation: inputs.operation, status: 'succeeded', environment: inputs.environment, sourceSha: inputs.sourceSha, resource: source, backup, commands, toolVersions: { wrangler: '4.128.0', node: process.version }, startedAt: started }, { assertions });
    }
    if (inputs.operation === 'migrate') {
      const migration = await checkedPath(cwd, inputs.migrationsDirectory);
      resource = verifyDatabaseIdentity(runner, inputs.dbName, inputs.expectedDbId, cwd);
      const exportPath = resolve(tempDir, 'before.sql');
      const exported = await exportDatabase(runner, inputs.dbName, cwd, exportPath);
      const backupInfo = await persistBackup(runner, exported.dump, inputs, resource, runId, cwd, tempDir);
      backup = { ...backupInfo, plaintextSha256: digest(exported.dump), byteLength: exported.dump.length, sourceRunAttempt: attempt };
      assertions.push({ name: 'pre_migration_export_persisted_and_authenticated_encryption', passed: true });
      const configPath = resolve(cwd, `.devops-recovery-${runId}-${attempt}.jsonc`);
      await writeFile(configPath, JSON.stringify({ name: inputs.dbName, d1_databases: [{ binding: 'RECOVERY_DB', database_name: inputs.dbName, database_id: resource.id, migrations_dir: migration.relative }] }), { mode: 0o600, flag: 'wx' });
      const migrationResult = runner(['d1', 'migrations', 'apply', inputs.dbName, '--remote', '--config', configPath], { cwd });
      assertions.push({ name: 'migration_applied_after_verified_export', passed: true });
      return wrapReceipt({ operation: inputs.operation, status: 'succeeded', environment: inputs.environment, sourceSha: inputs.sourceSha, resource, backup, commands, toolVersions: { wrangler: '4.128.0', node: process.version }, startedAt: started }, { assertions, migrationDirectory: migration.relative });
    }
    if (inputs.operation === 'restore') {
      const destination = verifyDatabaseIdentity(runner, inputs.destinationName, inputs.destinationId, cwd);
      const source = { name: inputs.dbName, id: inputs.expectedDbId };
      if (source.id === destination.id) fail('CONFLICTING_IDENTITIES', 'Restore destination resolved to the source database.');
      const schema = runner(['d1', 'execute', inputs.destinationName, '--remote', '--json', '--command', "SELECT name FROM sqlite_schema WHERE type='table'"], { cwd });
      const schemaJson = parseJsonPrivate(schema.stdout, 'Destination emptiness check');
      const rows = Array.isArray(schemaJson) && schemaJson.length === 1 && Array.isArray(schemaJson[0]?.results) ? schemaJson[0].results : (!Array.isArray(schemaJson) && Array.isArray(schemaJson.results) ? schemaJson.results : null);
      if (!rows || rows.some((row) => !row || typeof row.name !== 'string')) fail('INVALID_CLOUDFLARE_RESPONSE', 'Destination emptiness could not be established from the D1 response.');
      const applicationTables = rows.filter(({ name }) => !/^sqlite_[A-Za-z0-9_]+$/.test(name) && !/^_cf_[A-Za-z0-9_]+$/.test(name));
      if (applicationTables.length) fail('DESTINATION_NOT_EMPTY', 'Restore destination contains application tables.');
      assertions.push({ name: 'destination_has_no_application_tables', passed: true });
      const getPath = resolve(tempDir, 'backup.enc');
      const downloaded = runner(['r2', 'object', 'get', `${inputs.backupBucket}/${inputs.backupKey}`, '--file', getPath, '--remote'], { cwd });
      const encrypted = await readFile(getPath);
      if (digest(encrypted) !== inputs.backupDigest) fail('BACKUP_DIGEST_MISMATCH', 'Encrypted backup digest does not match the declared value.');
      const decrypted = decryptBackup(encrypted, authKey(), { environment: inputs.environment, sourceRepository: inputs.sourceRepository, sourceSha: inputs.backupSourceSha, runId: inputs.backupRunId, resourceId: inputs.expectedDbId, resourceName: inputs.dbName });
      if (decrypted.metadata.plaintextSha256 !== digest(decrypted.plaintext) || decrypted.metadata.resourceId !== source.id || decrypted.metadata.resourceName !== source.name) fail('BACKUP_PROVENANCE_MISMATCH', 'Backup source identity or payload digest is invalid.');
      const dump = decrypted.plaintext;
      validateSnapshot(dump);
      await writeFile(resolve(tempDir, 'restore.sql'), dump, { mode: 0o600, flag: 'wx' });
      const importResult = runner(['d1', 'execute', inputs.destinationName, '--remote', '--file', resolve(tempDir, 'restore.sql'), '--yes'], { cwd });
      const restoredPath = resolve(tempDir, 'restored.sql');
      const verify = await exportDatabase(runner, inputs.destinationName, cwd, restoredPath);
      const canonicalOriginal = canonicalDump(dump);
      const canonicalRestored = canonicalDump(verify.dump);
      if (canonicalOriginal !== canonicalRestored) fail('RESTORE_VERIFICATION_FAILED', 'Restored schema, data, or migration history did not match the backup.');
      assertions.push({ name: 'schema_rows_and_migration_history_match_export', passed: true });
      backup = { objectKey: inputs.backupKey, sha256: inputs.backupDigest, plaintextSha256: decrypted.metadata.plaintextSha256, sourceRunId: inputs.backupRunId };
      return wrapReceipt({ operation: inputs.operation, status: 'succeeded', environment: inputs.environment, sourceSha: inputs.sourceSha, source, destination, backup, commands, toolVersions: { wrangler: '4.128.0', node: process.version }, startedAt: started }, { assertions });
    }
    const worker = inputs.workerName;
    const version = inputs.previousVersionId;
    const before = runner(['versions', 'view', version, '--name', worker, '--json'], { cwd });
    const versionInfo = parseJsonPrivate(before.stdout, 'Worker version lookup');
    const versionId = versionInfo.id ?? versionInfo.version_id ?? versionInfo.version?.id;
    if (versionId !== version) fail('WORKER_VERSION_MISMATCH', 'Requested prior version does not belong to the requested Worker.');
    const trustedCheckHostname = inputs.workerCheckUrl ? await trustedWorkerHostname(inputs.accountId, worker) : undefined;
    if (trustedCheckHostname && new URL(inputs.workerCheckUrl).hostname.toLowerCase() !== trustedCheckHostname) fail('WORKER_CHECK_IDENTITY_MISMATCH', 'Worker check hostname does not match the selected Cloudflare account and Worker.');
    runner(['rollback', version, '--name', worker, '--message', `DP-001 recovery ${runId}.${attempt}`, '--yes'], { cwd });
    const status = runner(['deployments', 'status', '--name', worker, '--json'], { cwd });
    const deployment = parseJsonPrivate(status.stdout, 'Worker deployment verification');
    if (!Array.isArray(deployment.versions) || deployment.versions.some((entry) => !Number.isFinite(entry.percentage) || typeof entry.version_id !== 'string')) fail('ROLLBACK_VERIFICATION_FAILED', 'Worker deployment response did not include supported traffic percentages.');
    const active = deployment.versions.filter((entry) => entry.percentage === 100);
    if (active.length !== 1 || deployment.versions.reduce((sum, entry) => sum + entry.percentage, 0) !== 100) fail('ROLLBACK_VERIFICATION_FAILED', 'Worker deployment did not report one complete active version at 100% traffic.');
    const activeVersion = active[0].version_id;
    if (activeVersion !== version) fail('ROLLBACK_VERIFICATION_FAILED', 'Worker deployment did not report the requested active version.');
    assertions.push({ name: 'active_worker_version_matches_explicit_previous_version', passed: true });
    let applicationCheck;
    if (inputs.workerCheckUrl) {
      const url = new URL(inputs.workerCheckUrl);
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== trustedCheckHostname) fail('WORKER_CHECK_IDENTITY_MISMATCH', 'Worker check hostname does not match the selected Cloudflare account and Worker.');
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      if (response.redirected || (response.status >= 300 && response.status < 400) || (response.url && new URL(response.url).hostname.toLowerCase() !== trustedCheckHostname)) fail('WORKER_CHECK_REDIRECT_REJECTED', 'Worker check redirected outside the selected Worker identity or returned a redirect.');
      const body = await response.text();
      let payload;
      try { payload = JSON.parse(body); } catch { fail('WORKER_CHECK_FAILED', 'Worker response was not valid JSON.'); }
      if (!response.ok || payload.versionLabel !== inputs.workerCheckExpectedLabel || payload.database !== 'connected') fail('WORKER_CHECK_FAILED', 'Worker database-backed check did not report the expected version label and database state.');
      applicationCheck = { passed: true, httpStatus: response.status, database: 'connected', versionLabel: inputs.workerCheckExpectedLabel };
      assertions.push({ name: 'database_backed_worker_response_matches_version', passed: true });
    }
    return wrapReceipt({ operation: inputs.operation, status: 'succeeded', environment: inputs.environment, sourceSha: inputs.sourceSha, resource: { workerName: worker }, previousVersionId: version, activeVersionId: activeVersion, applicationCheck, commands, toolVersions: { wrangler: '4.128.0', node: process.version }, startedAt: started }, { assertions });
  } catch (error) {
    const known = error instanceof RecoveryError;
    return wrapReceipt({ operation: inputs.operation, status: 'failed', environment: inputs.environment, sourceSha: inputs.sourceSha, resource, backup, commands, toolVersions: { wrangler: '4.128.0', node: process.version }, startedAt: started }, {
      assertions,
      failure: { code: known ? error.code : 'UNEXPECTED_FAILURE', message: known ? error.message : 'Recovery failed; sensitive subprocess and runtime details were withheld.' },
    });
  } finally {
    await rm(resolve(workspace, `.devops-recovery-${runId}-${attempt}.jsonc`), { force: true }).catch(() => {});
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function canonicalDump(buffer) {
  const sql = buffer.toString('utf8');
  let out = ''; let quote = ''; let lineComment = false; let blockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]; const next = sql[i + 1];
    if (lineComment) {
      if (ch === '\r' && next === '\n') { lineComment = false; out += '\n'; i++; continue; }
      if (ch === '\n') { lineComment = false; out += '\n'; }
      continue;
    }
    if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
    if (quote) { out += ch; if (ch === quote) { if (next === quote) out += sql[++i]; else quote = ''; } continue; }
    if (ch === '\r' && next === '\n') { out += '\n'; i++; continue; }
    if (ch === '-' && next === '-') { lineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
    if (["'", '"', '`'].includes(ch)) quote = ch;
    out += ch;
  }
  if (quote || blockComment) fail('INVALID_EXPORT', 'SQL contains an unterminated quoted value or comment.');
  return out.trim();
}

export async function loadReleaseTrust(verifierDirectory, workspace) {
  const candidate = await resolveReleaseVerifierDirectory(verifierDirectory, workspace);
  const modulePath = resolve(candidate, 'scripts/releases/publish.mjs');
  const cliPath = resolve(candidate, 'packages/cli/src/index.ts');
  const [moduleUrl, cliSource] = await Promise.all([realpath(modulePath), readFile(cliPath, 'utf8')]);
  const match = cliSource.match(/PINNED_RELEASE_PUBLIC_KEY\s*=\s*['"]([A-Za-z0-9_+/=-]+)['"]/u);
  if (!match) fail('INVALID_RELEASE_TRUST', 'Pinned Serious Skills source has no recognized runtime release trust key.');
  let verifier;
  try { verifier = await import(pathToFileURL(moduleUrl).href); } catch { fail('INVALID_RELEASE_TRUST', 'Pinned Serious Skills publication verifier could not be loaded.'); }
  if (typeof verifier.verifyReleasePublication !== 'function') fail('INVALID_RELEASE_TRUST', 'Pinned Serious Skills publication verifier is unavailable.');
  return { verifyReleasePublication: verifier.verifyReleasePublication, publicKey: match[1] };
}

async function resolveReleaseVerifierDirectory(verifierDirectory, workspace) {
  if (verifierDirectory !== '../serious-skills') fail('INVALID_RELEASE_TRUST', 'Pinned Serious Skills verifier must use the designated sibling checkout.');
  const root = await realpath(workspace);
  const candidate = await realpath(resolve(root, verifierDirectory));
  if (candidate !== resolve(root, '..', 'serious-skills')) fail('INVALID_RELEASE_TRUST', 'Pinned Serious Skills verifier checkout resolved outside its designated location.');
  return candidate;
}

export function createReleaseIndexBackup({ rows, objects }) {
  if (!Array.isArray(rows) || rows.length === 0) fail('EMPTY_RELEASE_INDEX', 'Release index contains no signed releases.');
  const byKey = new Map(objects.map((object) => [object.key, Buffer.from(object.bytes)]));
  const objectRecords = [];
  for (const row of rows) {
    for (const key of [row.manifest_r2_key, row.artifact_id]) {
      const bytes = byKey.get(key);
      if (!key || !bytes?.length) fail('MISSING_RELEASE_OBJECT', 'Release index references a missing or empty object.');
      objectRecords.push({ key, sha256: digest(bytes), bytesBase64: bytes.toString('base64') });
    }
  }
  if (objectRecords.length !== byKey.size) fail('UNREFERENCED_RELEASE_OBJECT', 'Release backup contains objects not referenced by its index.');
  return Buffer.from(JSON.stringify({ format: 'serious-skills-release-index-backup/v1', rows, objects: objectRecords }));
}

export function restoreReleaseIndexBackup(serialized, existingKeys = []) {
  let bundle;
  try { bundle = JSON.parse(Buffer.from(serialized).toString('utf8')); } catch { fail('CORRUPT_RELEASE_BACKUP', 'Release-index backup is invalid.'); }
  if (bundle.format !== 'serious-skills-release-index-backup/v1' || !Array.isArray(bundle.rows) || !Array.isArray(bundle.objects)) fail('CORRUPT_RELEASE_BACKUP', 'Release-index backup format is invalid.');
  const existing = new Set(existingKeys);
  if (bundle.objects.some((object) => existing.has(object.key))) fail('RELEASE_OBJECT_CONFLICT', 'Restore destination already contains a referenced immutable object.');
  const objects = bundle.objects.map((object) => {
    const bytes = Buffer.from(object.bytesBase64, 'base64');
    if (!bytes.length || digest(bytes) !== object.sha256) fail('CORRUPT_RELEASE_BACKUP', 'Release-index backup object digest is invalid.');
    return { key: object.key, bytes };
  });
  return { rows: bundle.rows, objects };
}

function extractQueryRows(result) {
  const containers = Array.isArray(result) ? result : [result];
  for (const entry of containers) {
    if (Array.isArray(entry?.results)) return entry.results;
    if (Array.isArray(entry?.result?.results)) return entry.result.results;
  }
  fail('INVALID_CLOUDFLARE_RESPONSE', 'D1 query response did not include a recognized rows array.');
}

function sqlLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  fail('INVALID_RELEASE_ROW', 'Release row contains an unsupported SQL value.');
}

async function downloadReleaseObjects(runner, bucketName, rows, tempDir, cwd) {
  const keys = [...new Set(rows.flatMap((row) => [row.manifest_r2_key, row.artifact_id]))];
  const objects = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== 'string' || !key || key.startsWith('/') || key.split('/').includes('..')) fail('INVALID_RELEASE_OBJECT_KEY', 'Release object key is invalid.');
    const path = resolve(tempDir, `release-object-${i}`);
    runner(['r2', 'object', 'get', `${bucketName}/${key}`, '--file', path, '--remote'], { cwd });
    objects.push({ key, bytes: await readFile(path) });
  }
  return objects;
}

export async function verifyReleaseIndex({ rows, objects, publicKey, verifyReleasePublication }) {
  if (!Array.isArray(rows) || rows.length === 0) fail('EMPTY_RELEASE_INDEX', 'Release index contains no signed releases.');
  if (!publicKey || typeof verifyReleasePublication !== 'function') fail('MISSING_RELEASE_TRUST', 'A trusted public key and the immutable release verifier are required.');
  const byKey = new Map(objects.map((object) => [object.key, Buffer.from(object.bytes)]));
  const verified = [];
  for (const row of rows) {
    if (!row.product || !row.version || !row.published_at || !row.minimum_cli_version || !row.sha256 || !row.ed25519_signature || !row.artifact_id || !Number.isInteger(row.artifact_size) || !row.manifest_r2_key || !row.manifest_sha256 || !row.immutable_at) fail('INVALID_RELEASE_ROW', 'Release index row is missing required immutable fields.');
    const manifest = byKey.get(row.manifest_r2_key);
    const archive = byKey.get(row.artifact_id);
    if (!manifest?.length || !archive?.length) fail('MISSING_RELEASE_OBJECT', 'Release index references a missing or empty object.');
    if (digest(manifest) !== row.manifest_sha256 || digest(archive) !== row.sha256 || archive.byteLength !== row.artifact_size) fail('RELEASE_OBJECT_DIGEST_MISMATCH', 'Release object digest or size does not match the immutable index.');
    const bucket = { get: async (key) => {
      const bytes = byKey.get(key);
      return bytes ? { arrayBuffer: async () => bytes } : null;
    } };
    const verdict = await verifyReleasePublication({ bucket, record: row, publicKey });
    if (verdict !== true) fail('INVALID_RELEASE_SIGNATURE', 'Release signature verification failed.');
    verified.push({ product: row.product, version: row.version, manifestSha256: row.manifest_sha256, archiveSha256: row.sha256 });
  }
  return { status: 'verified', releases: verified };
}

export async function verifyEd25519Publication({ bucket, record, publicKey }) {
  let manifestBytes;
  let archiveBytes;
  try {
    const [manifestObject, archiveObject] = await Promise.all([bucket.get(record.manifest_r2_key), bucket.get(record.artifact_id)]);
    if (!manifestObject || !archiveObject) return false;
    manifestBytes = Buffer.from(await manifestObject.arrayBuffer());
    archiveBytes = Buffer.from(await archiveObject.arrayBuffer());
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    if (manifest.ed25519Signature !== record.ed25519_signature) return false;
    if (manifest.sha256 !== record.sha256 || manifest.artifactId !== record.artifact_id || manifest.artifactSize !== record.artifact_size) return false;
    if (manifest.product !== record.product || manifest.version !== record.version || manifest.publishedAt !== record.published_at || manifest.minimumCliVersion !== record.minimum_cli_version) return false;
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
    const key = createPublicKey(publicKey.includes('BEGIN PUBLIC KEY') ? publicKey : Buffer.from(publicKey, 'base64'));
    return digest(archiveBytes) === record.sha256
      && archiveBytes.length === record.artifact_size
      && digest(manifestBytes) === record.manifest_sha256
      && verifySignature(null, signedBytes, key, Buffer.from(record.ed25519_signature, 'base64'));
  } catch {
    return false;
  }
}

async function main() {
  let inputs;
  let receipt;
  try {
    inputs = parseInputs(process.env);
    receipt = await runRecovery(inputs, { workspace: process.env.SOURCE_DIRECTORY || process.cwd() });
  } catch (error) {
    receipt = wrapReceipt({ operation: process.env.OPERATION ?? 'unknown', status: 'failed' }, {
      failure: { code: error instanceof RecoveryError ? error.code : 'INVALID_INPUT', message: error instanceof RecoveryError ? error.message : 'Inputs were invalid; details were withheld.' },
    });
  }
  await writeReceipt(inputs?.receiptPath ?? 'recovery-receipt.json', receipt);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  if (receipt.status !== 'succeeded') process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    const receipt = wrapReceipt({ operation: process.env.OPERATION ?? 'unknown', status: 'failed' }, { failure: { code: error instanceof RecoveryError ? error.code : 'INVALID_INPUT', message: error instanceof RecoveryError ? error.message : 'Inputs were invalid; details were withheld.' } });
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    process.exitCode = 1;
  });
}
