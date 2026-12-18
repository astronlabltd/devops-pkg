import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fields } from '../scripts/hub-lint.mjs';

const workflow = name => fields(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
const build = workflow('build'), release = workflow('release');
const step = (doc, label) => {
  const index = doc.findIndex(f => ['name', 'id'].includes(f.key) && f.value === label);
  assert.ok(index >= 0, label);
  return doc.slice(index).find(f => f.key === 'run').value;
};
const schema = release.find(field => field.key === 'DEPLOY_SCHEMA').value;

function sandbox(t) {
  const root = mkdtempSync(join(process.cwd(), '.workflow-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'output');
  const temp = join(root, 'temp');
  const incoming = join(temp, 'incoming');
  const delivery = join(temp, 'delivery');
  mkdirSync(incoming, { recursive: true });
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, '.devops'));
  function execute(script, env = {}, bash = false) {
    writeFileSync(output, '');
    const result = spawnSync(bash ? 'bash' : 'python3', bash ? ['-eo', 'pipefail', '-c', script] : ['-I', '-B', '-c', script], {
      cwd: root, encoding: 'utf8',
      env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: output, ...env }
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
  function verify(digest) {
    rmSync(delivery, { recursive: true, force: true });
    return execute(step(release, 'verify'), { EXPECTED: digest, DEPLOY_SCHEMA: schema, STAGE: 'staging' });
  }
  return { root, delivery, incoming, execute, pack, verify };
}

test('runner validation occurs before scheduling caller code', t => {
  const { execute } = sandbox(t);
  for (const labels of [['ubuntu-24.04'], ['self-hosted', 'app-factory'], ['self-hosted', 'ios-mac']]) {
    const result = execute(step(build, 'check'), { LABELS: JSON.stringify(labels) });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.output.slice(7)), labels);
  }
  for (const labels of [['self-hosted'], ['self-hosted', 'ios-mac', 'other'], 'ubuntu-24.04', { group: 'private' }])
    assert.notEqual(execute(step(build, 'check'), { LABELS: JSON.stringify(labels) }).status, 0);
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
  assert.equal(release[release.findIndex(f => f.value === label) + 1].value, 'always()');
  const clean = () => execute(step(release, label), {}, true);
  assert.equal(clean().status, 0);
  assert.ok(!readdirSync(delivery).includes('keystore'));
  mkdirSync(file);
  assert.notEqual(clean().status, 0);
});
