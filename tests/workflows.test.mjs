import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseWorkflow } from '../scripts/workflow-yaml.mjs';

const workflow = name => parseWorkflow(readFileSync('.github/workflows/' + name + '.yml', 'utf8')).root;
const build = workflow('build'), release = workflow('release');
const step = (doc, label) => {
  const steps = Object.values(doc.jobs).flatMap(job => job.steps);
  const match = steps.find(item => item.name === label || item.id === label);
  assert.ok(match?.run, label);
  return match.run;
};

function sandbox(t) {
  const root = mkdtempSync(join(process.cwd(), '.workflow-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'output');
  const temp = join(root, 'temp');
  const incoming = join(temp, 'incoming');
  const delivery = join(temp, 'delivery');
  mkdirSync(incoming, { recursive: true });
  for (const dir of ['deploy', 'schemas', 'scripts']) mkdirSync(join(root, 'hub', dir), { recursive: true });
  for (const file of ['deploy/verify.mjs', 'deploy/build-tar.mjs', 'deploy/manifest.mjs', 'schemas/deploy.schema.json', 'scripts/release-d1.mjs'])
    copyFileSync(file, join(root, 'hub', file));
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, '.devops'));
  function execute(script, env = {}, bash = false) {
    writeFileSync(output, '');
    const result = spawnSync(bash ? '/bin/bash' : 'python3', bash ? ['-eo', 'pipefail', '-c', script] : ['-I', '-B', '-c', script], {
      cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: root, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...env }
    });
    if (result.error) throw result.error;
    return { ...result, output: readFileSync(output, 'utf8') };
  }
  function pack(config) {
    if (config !== undefined) writeFileSync(join(root, '.devops/deploy.json'), config);
    rmSync(join(incoming, 'build.tar'), { force: true });
    const result = execute(step(build, 'pack'), {
      RUNNER_TEMP: incoming, ARTIFACT_PATH: 'dist', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '2'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, /^name=build-1-2\ndigest=[0-9a-f]{64}\n$/);
    return result.output.trim().split('digest=')[1];
  }
  function verify(digest, STAGE = 'staging') {
    rmSync(delivery, { recursive: true, force: true });
    return execute(step(release, 'verify'), { EXPECTED: digest, STAGE }, true);
  }
  return { root, delivery, incoming, execute, pack, verify };
}

test('runner validation occurs before scheduling caller code', () => {
  // One job only: a separate checking job bills a hosted minute per run.
  assert.deepEqual(Object.keys(build.jobs), ['build']);
  const match = build.jobs.build['runs-on'].match(
    /^\$\{\{ fromJSON\(contains\(fromJSON\('(\[[^']+\])'\), join\(fromJSON\(inputs\.runner\), ','\)\) && inputs\.runner \|\| 'Unsupported runner labels'\) \}\}$/);
  assert.ok(match, build.jobs.build['runs-on']);
  assert.deepEqual(JSON.parse(match[1]), [
    'ubuntu-latest', 'ubuntu-24.04', 'ubuntu-22.04', 'macos-latest', 'macos-15', 'macos-14',
    'windows-latest', 'windows-2025', 'windows-2022', 'self-hosted,app-factory', 'self-hosted,ios-mac'
  ]);
  // The fallback must stay unparsable, or an unsupported runner would be scheduled.
  assert.throws(() => JSON.parse('Unsupported runner labels'));
});

test('deterministic tar, digest and checksum verification with verify-only defaults', t => {
  const { root, incoming, pack, verify } = sandbox(t);
  writeFileSync(join(root, 'dist/result.txt'), 'original');
  const digest = pack();
  assert.equal(pack(), digest);
  const result = verify(digest);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, 'target=none\n');
  writeFileSync(join(root, 'dist/result.txt'), 'modified');
  const changed = pack();
  assert.notEqual(digest, changed);
  assert.match(verify(digest).stderr, /digest mismatch/);
  writeFileSync(join(incoming, 'build.tar.sha256'), 'invalid');
  assert.match(verify(changed).stderr, /digest mismatch/);
});

test('PAX paths and empty payloads round-trip without extraction by name', t => {
  const { root, delivery, pack, verify } = sandbox(t);
  writeFileSync(join(root, 'dist', 'é'.repeat(60)), 'extra');
  writeFileSync(join(root, 'dist', 'worker.mjs'), '');
  const result = verify(pack('{"target":"cloudflare-worker","name":"worker"}'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(join(delivery, 'worker.mjs')).size, 0);
});

test('matching digests cannot hide truncation, damaged headers or malformed PAX lengths', t => {
  const { root, pack, incoming, verify } = sandbox(t);
  writeFileSync(join(root, 'dist', 'a'.repeat(120)), 'long name');
  pack();
  const file = join(incoming, 'build.tar');
  const original = readFileSync(file);
  const pax = original.indexOf(' path=');
  assert.ok(pax > 0);
  const badHeader = Buffer.from(original);
  badHeader[0] ^= 1;
  const badLength = Buffer.from(original);
  badLength[pax - 1] = 'x'.charCodeAt(0);
  for (const damaged of [original.subarray(0, 513), badHeader, badLength]) {
    writeFileSync(file, damaged);
    const digest = createHash('sha256').update(damaged).digest('hex');
    writeFileSync(file + '.sha256', digest + '  build.tar\n');
    const result = verify(digest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unsafe or duplicate/);
  }
});

test('schema admits prebuilt targets and isolates payloads from caller configuration', t => {
  const { root, delivery, pack, verify } = sandbox(t);
  for (const name of ['wrangler.toml', 'package.json', '.npmrc', 'worker.mjs', 'app.aab'])
    writeFileSync(join(root, 'dist', name), 'untrusted');
  const worker = verify(pack('{"target":"cloudflare-worker","name":"example"}'));
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(worker.output, 'target=cloudflare-worker\n');
  assert.deepEqual(readdirSync(delivery).sort(), ['worker.mjs', 'wrangler.json']);
  const config = JSON.parse(readFileSync(join(delivery, 'wrangler.json')));
  assert.deepEqual(config.env, { staging: { name: 'example-staging' } });
  assert.equal(config.build, undefined);
  const android = verify(pack('{"target":"android-aab"}'));
  assert.equal(android.status, 0, android.stderr);
  assert.equal(android.output, 'target=android-aab\n');
  assert.deepEqual(readdirSync(delivery), ['app.aab']);
});

test('schema refuses malformed, duplicate, unknown and irrelevant fields and missing payloads', t => {
  const { pack, verify } = sandbox(t);
  for (const config of [
    'null', '[]', '{', '{}', '{"target":"bad"}', '{"target":"none","target":"none"}',
    '{"target":"none","command":"true"}', '{"target":"android-aab","name":"x"}',
    '{"target":"none","t\\u0061rget":"none"}',
    '{"target":"cloudflare-worker"}', '{"target":"cloudflare-worker","name":"../escape"}',
    '{"target":"cloudflare-worker","name":"x","build":{"command":"false"}}'
  ]) {
    const result = verify(pack(config));
    assert.notEqual(result.status, 0, config);
    assert.match(result.stderr, /Invalid deploy/);
    assert.equal(result.output, '');
  }
  assert.match(verify(pack('{"target":"android-aab"}')).stderr, /Missing app.aab/);
});

test('input and required-secret checks fail closed without running deployment tools', t => {
  const { execute } = sandbox(t);
  const validate = env => execute(step(release, 'Check inputs'), env, true).status;
  assert.equal(validate({ ARTIFACT: 'build-1-2', STAGE: 'production' }), 0);
  assert.notEqual(validate({ ARTIFACT: 'build-1-2', STAGE: 'dev' }), 0);
  assert.notEqual(validate({ ARTIFACT: '../build', STAGE: 'staging' }), 0);
  for (const [label, secret] of [['Sign and verify AAB', 'ANDROID_KEYSTORE_B64'], ['Deploy prebuilt Worker', 'CLOUDFLARE_API_TOKEN']]) {
    const result = execute(step(release, label), {}, true);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('Missing ' + secret));
  }
});

test('release rejects duplicate members, path escapes and links even with matching digests', t => {
  const { execute, verify, incoming } = sandbox(t);
  for (const extra of ['duplicate', 'escape', 'symlink']) {
    const result = execute(`
import io, os, hashlib, tarfile
from pathlib import Path
archive = Path(os.environ['DEST']) / 'build.tar'
with tarfile.open(archive, 'w') as tar:
    name = '.devops/deploy.json'
    data = b'{"target":"none"}'
    info = tarfile.TarInfo(name)
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))
    kind = os.environ['EXTRA']
    entry = tarfile.TarInfo(name if kind == 'duplicate' else '../bad' if kind == 'escape' else 'link')
    if kind == 'symlink':
        entry.type = tarfile.SYMTYPE
        entry.linkname = name
    tar.addfile(entry)
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
archive.with_suffix('.tar.sha256').write_text(digest + '  build.tar\\n')
print(digest)
`, { DEST: incoming, EXTRA: extra });
    assert.equal(result.status, 0, result.stderr);
    assert.match(verify(result.stdout.trim()).stderr, /Unsafe or duplicate/);
  }
});

test('failed signing keeps decoded data private and always-cleanup propagates errors', t => {
  const { root, delivery, execute } = sandbox(t);
  mkdirSync(delivery, { mode: 0o700 });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // Simulate a noisy failed Java invocation. Never invoke a real signing tool.
  writeFileSync(join(bin, 'java'), '#!/bin/sh\nprintf "%s" "$ANDROID_KEY_ALIAS" >&2\nexit 1\n', { mode: 0o755 });
  const canary = 'fake-test-value';
  const failed = execute(step(release, 'Sign and verify AAB'), {
    PATH: bin + ':' + process.env.PATH,
    ANDROID_KEYSTORE_B64: Buffer.from(canary).toString('base64'),
    ANDROID_KEYSTORE_PASSWORD: canary, ANDROID_KEY_ALIAS: canary, ANDROID_KEY_PASSWORD: canary
  }, true);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /AAB signing or verification failed/);
  assert.ok(![failed.stdout, failed.stderr, failed.output].join('').includes(canary));
  const file = join(delivery, 'keystore');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), canary);
  const label = 'Remove signing material';
  assert.equal(release.jobs.release.steps.find(item => item.name === label).if,
    "always() && runner.environment == 'github-hosted'");
  const clean = () => execute(step(release, label), {}, true);
  assert.equal(clean().status, 0);
  assert.ok(!readdirSync(delivery).includes('keystore'));
  mkdirSync(file);
  assert.notEqual(clean().status, 0);
});

test('optional approval gate preserves event restrictions and serializes each deployment stage', () => {
  const input = release.on.workflow_call.inputs['deploy-environment'];
  assert.deepEqual({ ...input }, { type: 'string', required: 'false', default: '' });
  assert.deepEqual(Object.keys(release.jobs), ['release', 'release-approved']);
  const direct = release.jobs.release, gated = release.jobs['release-approved'];
  assert.equal(direct.environment, undefined);
  assert.equal(gated.environment, '${{ inputs.deploy-environment }}');
  assert.equal(direct.steps, gated.steps);
  const guard = "(github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && " +
    "(github.ref == format('refs/heads/{0}', github.event.repository.default_branch) || " +
    "startsWith(github.ref, 'refs/tags/'))))";
  for (const [job, comparison] of [[direct, '=='], [gated, '!=']])
    assert.equal(job.if.replace(/\s+/g, ' '), "inputs.deploy-environment " + comparison + " '' && " + guard);
  assert.deepEqual({ ...release.concurrency }, {
    group: 'release-${{ github.repository }}-${{ inputs.environment }}',
    'cancel-in-progress': 'false'
  });
});

test('first release step requires the hosted runner context even on a matching label', t => {
  const { execute } = sandbox(t);
  for (const job of Object.values(release.jobs)) {
    const first = job.steps[0];
    assert.equal(first.if, undefined);
    assert.equal(first['continue-on-error'], undefined);
    assert.equal(first.env.HOST, '${{ runner.environment }}');
    assert.equal(execute(first.run, { HOST: 'github-hosted' }, true).status, 0);
    for (const HOST of ['self-hosted', '', 'unknown'])
      assert.notEqual(execute(first.run, { HOST }, true).status, 0);
  }
});

test('release tools and schemas match HUB_REF when available locally', t => {
  const ref = release.env.HUB_REF;
  assert.match(ref, /^[a-f0-9]{40}$/);
  const git = (...args) => spawnSync('git', args, {
    encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }
  });
  const pin = git('cat-file', '-e', ref + '^{commit}');
  if (pin.error) throw pin.error;
  if (pin.status !== 0) return t.skip('HUB_REF is absent from local history');
  const diff = git('diff', '--exit-code', ref, 'HEAD', '--', 'deploy', 'schemas', 'scripts/release-d1.mjs');
  assert.equal(diff.status, 0, diff.stderr || diff.stdout);
});

test('Worker install and deploy use only the locked hub tool directory', t => {
  const { root, delivery, pack, verify, execute } = sandbox(t);
  const manifest = JSON.parse(readFileSync('deploy/wrangler/package.json'));
  const lock = JSON.parse(readFileSync('deploy/wrangler/package-lock.json'));
  assert.deepEqual(manifest.dependencies, { wrangler: '4.176.0' });
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(lock.packages['node_modules/wrangler'].version, '4.176.0');
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (name) assert.match(entry.integrity, /^sha512-/);
  }
  writeFileSync(join(root, 'dist/worker.mjs'), 'export default {};');
  assert.equal(verify(pack('{"target":"cloudflare-worker","name":"test"}')).status, 0);
  const prefix = join(root, 'hub/deploy/wrangler');
  const bin = join(prefix, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  const stub = '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "$GITHUB_OUTPUT"\n';
  for (const command of ['npm', 'wrangler']) writeFileSync(join(bin, command), stub, { mode: 0o755 });
  const installed = execute(step(release, 'Install hub Wrangler'), { PATH: bin }, true);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(installed.output.trim().split('\n'), [root, 'ci', '--ignore-scripts', '--prefix', prefix]);
  const deployed = execute(step(release, 'Deploy prebuilt Worker'), {
    STAGE: 'production', CLOUDFLARE_API_TOKEN: 'fake', CLOUDFLARE_ACCOUNT_ID: 'fake'
  }, true);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(deployed.output.trim().split('\n'),
    [delivery, 'deploy', '--no-bundle', '--config', 'wrangler.json', '--env', 'production']);
});

const factory = {
  target: 'cloudflare-worker', name: 'app-factory',
  compatibility_date: '2026-01-12', compatibility_flags: ['nodejs_compat'],
  keep_vars: true, triggers: { crons: ['0 * * * *'] },
  backup_bucket: 'factory-backups',
  d1: [{ binding: 'DB', database_name: 'app-factory', migrations_dir: 'db/migrations',
    database_id: { staging: 'test-id', production: 'live-id' } }],
  smoke: { url: { staging: 'https://staging.example.com/health', production: 'https://example.com/health' },
    expect_status: 204 }
};

function factoryArtifact(t, config = factory) {
  const box = sandbox(t);
  const dist = join(box.root, 'dist');
  writeFileSync(join(dist, 'worker.mjs'), 'export default {};');
  writeFileSync(join(dist, 'wrangler.toml'), 'database_id = "__D1_DATABASE_ID__"');
  const dir = join(dist, 'db/migrations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wrangler.json'), '{"build":{"command":"exit 1"}}');
  writeFileSync(join(dir, '01.sql'), 'CREATE TABLE users(id INTEGER PRIMARY KEY);');
  writeFileSync(join(dir, '02.sql'), 'DROP TABLE users;');
  writeFileSync(join(dir, '03.sql'), '-- devops:destructive\r\nDELETE FROM users;');
  return { ...box, digest: box.pack(JSON.stringify(config)) };
}

test('app-factory selects only the requested stage, SQL and public smoke parameters', t => {
  const { root, delivery, digest, verify, execute } = factoryArtifact(t);
  for (const stage of ['staging', 'production']) {
    const result = verify(digest, stage);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, 'target=cloudflare-worker\nbackup_bucket=factory-backups\nsmoke_url=' +
      factory.smoke.url[stage] + '\nexpect_status=204\n');
    assert.deepEqual(readdirSync(delivery).sort(), ['migrations-0', 'worker.mjs', 'wrangler.json']);
    assert.deepEqual(readdirSync(join(delivery, 'migrations-0')).sort(), ['01.sql', '02.sql', '03.sql']);
    assert.deepEqual(JSON.parse(readFileSync(join(delivery, 'wrangler.json'))), {
      main: 'worker.mjs', compatibility_flags: ['nodejs_compat'], compatibility_date: '2026-01-12',
      keep_vars: true, triggers: factory.triggers,
      env: { [stage]: { name: 'app-factory-' + stage, d1_databases: [{
        binding: 'DB', database_name: 'app-factory', database_id: factory.d1[0].database_id[stage],
        migrations_dir: 'migrations-0'
      }] } }
    });
  }
  writeFileSync(join(root, 'curl'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$GITHUB_OUTPUT"\nprintf "%s" "$STATUS"\nexit "$CODE"\n', { mode: 0o755 });
  const smoke = (STATUS, CODE = '0') => execute(step(release, 'Smoke test Worker'), {
    SMOKE_URL: factory.smoke.url.production, EXPECT_STATUS: '204', PATH: root + ':' + process.env.PATH, STATUS, CODE
  }, true);
  const ok = smoke('204');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(ok.output.trim().split('\n'), ['--disable', '--silent', '--globoff', '--proto', '=https',
    '--max-time', '30', '--output', '/dev/null', '--write-out', '%{http_code}', '--', factory.smoke.url.production]);
  assert.notEqual(smoke('200').status, 0);
  assert.notEqual(smoke('204', '1').status, 0);
});

test('unprovisioned D1 bindings block only the selected stage before release outputs', t => {
  const secondary = { ...factory.d1[0], binding: 'DB2', database_name: 'secondary',
    database_id: { staging: 'second-id', production: null } };
  const { verify, pack, digest, delivery } = factoryArtifact(t, {
    ...factory, keep_vars: false, d1: [...factory.d1, secondary]
  });
  const staging = verify(digest, 'staging');
  assert.equal(staging.status, 0, staging.stderr);
  assert.equal(JSON.parse(readFileSync(join(delivery, 'wrangler.json'))).keep_vars, false);
  const production = verify(digest, 'production');
  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /DB2.*database_id.*production/);
  assert.equal(production.output, '');
  assert.equal(existsSync(delivery), false);

  secondary.database_id.staging = null;
  const both = pack(JSON.stringify({ ...factory, d1: [secondary] }));
  for (const stage of ['staging', 'production']) {
    const result = verify(both, stage);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp('DB2.*database_id.*' + stage));
    assert.equal(result.output, '');
  }
});

const encryptionKey = Buffer.from('canary-backup-key'.padEnd(32, '!')).toString('base64');
const row = "INSERT INTO users VALUES ('canary-sql-row');";
function migrationRunner(t, config) {
  const { root, digest, verify, execute } = factoryArtifact(t, config);
  const verified = verify(digest, 'production');
  assert.equal(verified.status, 0, verified.stderr);
  const bin = join(root, 'hub/deploy/wrangler/node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'wrangler'), readFileSync('tests/fixtures/wrangler'), { mode: 0o755 });
  const LOG = join(root, 'log'), GITHUB_STEP_SUMMARY = join(root, 'summary');
  return (PENDING, extra = {}) => {
    writeFileSync(LOG, '');
    writeFileSync(GITHUB_STEP_SUMMARY, '');
    const result = execute(step(release, 'Migrate D1'), {
      STAGE: 'production', GITHUB_REPOSITORY: 'org/app-factory', GITHUB_SHA: 'a'.repeat(40),
      BACKUP_BUCKET: factory.backup_bucket, BACKUP_ENCRYPTION_KEY: encryptionKey,
      CLOUDFLARE_API_TOKEN: 'fake', CLOUDFLARE_ACCOUNT_ID: 'fake',
      LOG, ROW: row, GITHUB_STEP_SUMMARY, PENDING, ...extra
    }, true);
    const summary = readFileSync(GITHUB_STEP_SUMMARY, 'utf8');
    for (const value of [result.stdout, result.stderr, result.output, summary]) {
      assert.ok(!value.includes(encryptionKey) && !value.includes('canary-backup-key'));
      assert.ok(!value.includes('canary-sql-row'));
    }
    const log = readFileSync(LOG, 'utf8').trim().split('\n');
    if (log.includes('export')) {
      const plain = readFileSync(LOG + '.path', 'utf8');
      assert.equal(existsSync(plain), false);
      assert.equal(existsSync(plain + '.enc'), false);
    }
    return { ...result, summary, log, LOG };
  };
}

test('D1 refuses without both destructive approvals or a valid key, and skips empty plans', t => {
  const run = migrationRunner(t);
  for (const [file, extra, message] of [
    ['02.sql', { ALLOW_DESTRUCTIVE: 'true' }, /devops:destructive/],
    ['03.sql', {}, /allow-destructive/],
    ['03.sql,02.sql', { ALLOW_DESTRUCTIVE: 'true' }, /devops:destructive/],
    ['01.sql', { BACKUP_ENCRYPTION_KEY: '' }, /BACKUP_ENCRYPTION_KEY/],
    ['01.sql', { BACKUP_ENCRYPTION_KEY: encryptionKey + '!' }, /BACKUP_ENCRYPTION_KEY/],
    ['unknown.sql', {}, /Missing pending/]
  ]) {
    const result = run(file, extra);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.deepEqual(result.log, ['list']);
  }
  const empty = run('', { BACKUP_ENCRYPTION_KEY: '' });
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(empty.log, ['list']);
  assert.equal(empty.summary, 'D1 pending 0, destructive 0\n\n');
});

test('D1 uploads a decryptable authenticated export before cleanup and apply', t => {
  const run = migrationRunner(t);
  const result = run('01.sql,03.sql', { ALLOW_DESTRUCTIVE: 'true' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.log, ['list', 'info', 'export', 'put', 'apply', 'plaintext gone']);
  const object = readFileSync(result.LOG + '.object', 'utf8');
  assert.match(object, /^factory-backups\/org\/app-factory\/app-factory\/\d{4}-\d\d-\d\dT[\d:.]+Z-a{40}\.sql\.enc$/);
  assert.equal(result.summary, 'D1 pending 2, destructive 1\n\nBookmark `001-ABC` · Backup `' + object + '`\n\nD1 applied 2\n\n');
  const bytes = readFileSync(result.LOG + '.enc');
  assert.ok(!bytes.includes(row));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(encryptionKey, 'base64'), bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(-16));
  assert.equal(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(), row);
});

test('D1 fails closed and cleans temporary exports on noisy tool failures', t => {
  const run = migrationRunner(t);
  const order = ['list', 'info', 'export', 'put', 'apply'];
  for (const FAIL of ['export', 'put', 'apply']) {
    const result = run('01.sql', { FAIL });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.log.filter(item => item !== 'plaintext gone'), order.slice(0, order.indexOf(FAIL) + 1));
    if (FAIL === 'apply') assert.match(result.summary, /001-ABC/);
  }
});

test('D1 preflights every binding before mutating the first database', t => {
  const second = { ...factory.d1[0], binding: 'DB2', database_name: 'secondary',
    database_id: { staging: 's2', production: 'p2' } };
  const run = migrationRunner(t, { ...factory, d1: [...factory.d1, second] });
  const result = run('01.sql');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /devops:destructive/);
  assert.deepEqual(result.log, ['list', 'list']);
  assert.equal(result.summary, 'D1 pending 2, destructive 1\n\n');
});

test('D1 refuses missing migration directories and nested SQL outside the flat file contract', t => {
  const { root, verify, pack } = sandbox(t);
  writeFileSync(join(root, 'dist/worker.mjs'), '');
  const config = JSON.stringify(factory);
  assert.match(verify(pack(config)).stderr, /Missing D1 migrations/);
  const dir = join(root, 'dist/db/migrations/nested');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '01.sql'), 'SELECT 1;');
  assert.match(verify(pack(config)).stderr, /Invalid migration path/);
});
