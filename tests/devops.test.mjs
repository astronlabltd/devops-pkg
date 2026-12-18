import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { audit, main } from '../scripts/devops.mjs';
import { lintFile } from '../scripts/hub-lint.mjs';

const sha = '1'.repeat(40);
const newer = '2'.repeat(40);
const run = (...args) => {
  const lines = [];
  main(args, { log: line => lines.push(line) });
  return lines;
};
function temporary(t) {
  const root = mkdtempSync(join(process.cwd(), '.cli-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('adopt preflights all files, supports dry runs, idempotence and force', t => {
  const root = temporary(t);
  const dir = join(root, 'repo');
  const args = ['adopt', dir, '--tier', 'release', '--hub-sha', sha];
  assert.equal(run(...args, '--dry-run').length, 3);
  assert.equal(existsSync(dir), false);
  assert.equal(run(...args).length, 3);
  assert.deepEqual(run(...args), []);
  const ci = join(dir, '.github/workflows/ci.yml');
  const original = readFileSync(ci, 'utf8');
  assert.deepEqual(lintFile(ci, original), []);
  const script = join(dir, 'scripts/ci.sh');
  writeFileSync(script, 'custom');
  assert.throws(() => run(...args), /overwrite/);
  assert.equal(readFileSync(script, 'utf8'), 'custom');
  assert.equal(run(...args, '--force').length, 1);
  assert.equal(readFileSync(ci, 'utf8'), original);
  assert.throws(() => run('new', dir, '--hub-sha', 'main'), /SHA/);
  assert.throws(() => run('adopt', dir), /tier/);
});

test('adoption refuses a linked template destination even under force', t => {
  const root = temporary(t);
  symlinkSync('.', join(root, 'scripts'));
  assert.throws(() => run('new', root, '--hub-sha', sha, '--force'), /symlink/);
  assert.equal(existsSync(join(root, '.github')), false);
});

test('audit reports pin drift, missing, inconsistent and invalid config across tiers', t => {
  const dir = temporary(t);
  const verify = join(dir, 'verify'), skip = join(dir, 'skip');
  assert.equal(audit(dir).drift, 'missing');
  writeFileSync(join(dir, 'hub.lock'), sha + '\n');
  run('new', dir);
  run('adopt', verify, '--tier', 'verify', '--hub-sha', sha);
  run('adopt', skip, '--tier', 'skip');
  assert.equal(existsSync(join(verify, '.devops/deploy.json')), false);
  assert.deepEqual(JSON.parse(run('audit', dir, verify, skip, '--json')[0]), [
    { dir, tier: 'release', sha, drift: 'ok' },
    { dir: verify, tier: 'verify', sha, drift: 'ok' },
    { dir: skip, tier: 'skip', sha: null, drift: 'ok' }
  ]);
  assert.equal(audit(dir, { 'hub-sha': newer }).drift, 'stale');
  const ci = join(dir, '.github/workflows/ci.yml');
  const source = readFileSync(ci, 'utf8');
  for (const ref of ['main', newer]) {
    writeFileSync(ci, source.replace(sha, ref));
    assert.equal(audit(dir).drift, 'broken');
  }
  writeFileSync(ci, source);
  const deploy = join(dir, '.devops/deploy.json');
  writeFileSync(deploy, '{"target":"none","bad":true}');
  assert.equal(audit(dir).drift, 'broken');
  rmSync(deploy);
  assert.equal(audit(dir).drift, 'missing');
});

test('secret transfers use stdin, sanitize both providers and gh failures, leave no files', t => {
  const root = temporary(t);
  const file = join(root, 'map.json');
  const map = JSON.stringify({ KEY_A: 'bws:secret-id', KEY_B: 'bw:item-id/field', KEY_C: 'bw:item-id/password' });
  writeFileSync(file, map);
  const canary = ['private', 'canary', 'value'].join('-') + '\n$()';
  const args = ['secrets', 'push', 'owner/repo', '--map', file];
  const argv = [], stdout = [], stderr = [], inputs = [];
  const out = t.mock.method(process.stdout, 'write', chunk => { stdout.push(String(chunk)); return true; });
  const err = t.mock.method(process.stderr, 'write', chunk => { stderr.push(String(chunk)); return true; });
  for (const failure of [null, 'bws', 'bw', 'gh']) {
    const exec = (tool, command, input) => {
      argv.push([tool, ...command]);
      if (tool === failure) throw Error('child stderr: ' + canary);
      if (tool === 'gh') {
        inputs.push(input.toString());
        return canary;
      }
      if (tool === 'bws') return JSON.stringify({ value: canary });
      return JSON.stringify({ fields: [{ name: 'field', value: canary }], login: { password: canary } });
    };
    try { main(args, { exec, log: s => stdout.push(s) }); }
    catch (error) { stderr.push(error.message); }
  }
  out.mock.restore();
  err.mock.restore();
  assert.equal(inputs.length, 4);
  assert.ok(inputs.every(input => input === canary));
  assert.equal(stderr.length, 3);
  assert.deepEqual(argv[1], ['gh', 'secret', 'set', 'KEY_A', '--repo', 'owner/repo']);
  assert.deepEqual(readdirSync(root), ['map.json']);
  assert.equal(readFileSync(file, 'utf8'), map);
  for (const channel of [...stdout, ...stderr, ...argv.flat(), readFileSync(file, 'utf8')])
    assert.ok(!channel.includes(canary.trim()));
  assert.throws(() => main([...args, '--dry-run'], { exec: () => assert.fail() }), /Usage/);
});
