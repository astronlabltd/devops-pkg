import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { git, makeRepo, runAction, workspace } from './actions-harness.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const debug = { env: { RUNNER_DEBUG: '1', ACTIONS_STEP_DEBUG: 'true' } };
const clean = root => rmSync(root, { recursive: true, force: true });

test('checkout fetches the calling repository commit and preserves committed bytes', t => {
  const root = workspace();
  t.after(() => clean(root));
  const repo = makeRepo(root, { '.gitattributes': '*.txt text eol=crlf ident\n', 'source.txt': 'alpha\r\n$Id$\n' });
  const expected = git(repo.work, 'show', `${repo.commit}:source.txt`);
  const result = runAction('checkout', { commit: repo.commit, directory: 'checkout' }, {
    workspace: root, github: { token: 'checkout-token' },
    env: { GITHUB_SERVER_URL: `file://${root}`, GITHUB_REPOSITORY: 'owner/repo.git' }
  });
  assert.equal(result.status, 0, result.results.map(row => row.stderr).join('\n'));
  assert.equal(result.outputs.commit, repo.commit);
  assert.equal(readFileSync(join(root, 'checkout/source.txt')).compare(expected), 0);
  assert.equal(existsSync(join(root, 'checkout/.git')), false);
  assert.deepEqual(readdirSync(join(root, 'checkout')).sort(), ['.gitattributes', 'source.txt']);
});

test('checkout rejects wrong commits, occupied destinations and submodules', t => {
  const root = workspace();
  t.after(() => clean(root));
  const repo = makeRepo(root);
  const base = { workspace: root, env: { GITHUB_SERVER_URL: `file://${root}`, GITHUB_REPOSITORY: 'owner/repo.git' } };
  const wrong = runAction('checkout', { commit: '0'.repeat(40), directory: 'wrong' }, base);
  assert.equal(wrong.status, 1);
  assert.deepEqual(readdirSync(join(root, 'wrong')), []);
  mkdirSync(join(root, 'occupied'));
  writeFileSync(join(root, 'occupied/file'), 'x');
  assert.equal(runAction('checkout', { commit: repo.commit, directory: 'occupied' }, base).status, 1);
  git(repo.work, 'update-index', '--add', '--cacheinfo', `160000,${repo.commit},submodule`);
  git(repo.work, 'commit', '-qm', 'submodule fixture');
  const submodule = git(repo.work, 'rev-parse', 'HEAD').toString('ascii').trim();
  git(repo.work, 'push', repo.bare, 'HEAD');
  const rejected = runAction('checkout', { commit: submodule, directory: 'submodule' }, base);
  assert.equal(rejected.status, 1);
  assert.match(rejected.results[0].stderr, /Submodule entries are not allowed/);
});

test('check-digests checks content, inventory, symlinks and the list digest', t => {
  const root = workspace();
  t.after(() => clean(root));
  const directory = join(root, 'files'), list = join(root, 'list.sha256');
  mkdirSync(directory);
  writeFileSync(join(directory, 'a.txt'), 'one');
  writeFileSync(list, `${sha('one')}  a.txt\n`);
  const run = listSha => runAction('check-digests', { directory, list, 'list-sha256': listSha || '' }, { workspace: root });
  const valid = run(sha(readFileSync(list)));
  assert.equal(valid.status, 0);
  assert.equal(valid.outputs.sha256, sha(readFileSync(list)));
  const insideList = join(directory, 'inside.sha256');
  writeFileSync(insideList, `${sha('one')}  a.txt\n`);
  const inside = runAction('check-digests', { directory, list: insideList }, { workspace: root });
  assert.equal(inside.status, 0, inside.results[0].stderr);
  assert.equal(run('f'.repeat(64)).status, 1);
  writeFileSync(join(directory, 'a.txt'), 'two');
  assert.equal(run().status, 1);
  writeFileSync(join(directory, 'a.txt'), 'one');
  writeFileSync(join(directory, 'extra'), 'extra');
  assert.equal(run().status, 1);
  rmSync(join(directory, 'extra'));
  rmSync(join(directory, 'a.txt'));
  assert.equal(run().status, 1);
  symlinkSync(list, join(directory, 'link'));
  assert.equal(run().status, 1);
  rmSync(join(directory, 'link'));
  writeFileSync(join(directory, 'a.txt'), 'one');
  writeFileSync(list, `${sha('one')}  a.txt\n${sha('one')}  a.txt\n`);
  assert.equal(run().status, 1);
  writeFileSync(list, `${sha('one')}  ../escape\n`);
  assert.equal(run().status, 1);
  writeFileSync(list, '');
  assert.equal(run().status, 1);
});

test('pack is deterministic and its archive round-trips long and Unicode names', t => {
  const root = workspace();
  t.after(() => clean(root));
  const first = join(root, 'first'), second = join(root, 'second');
  mkdirSync(first); mkdirSync(second);
  const names = ['z.txt', 'a'.repeat(120), 'é'.repeat(55), 'empty/'];
  const makeFiles = (directory, ordered) => {
    for (const name of ordered) {
      const rel = name.endsWith('/') ? name.slice(0, -1) : name;
      const content = name.endsWith('/') ? null : `bytes:${name}`;
      const file = join(directory, rel);
      if (content === null) mkdirSync(file, { recursive: true });
      else { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, content); }
    }
  };
  makeFiles(first, names);
  makeFiles(second, [...names].reverse());
  const fileA = join(first, 'z.txt'), fileB = join(second, 'z.txt');
  chmodSync(fileA, 0o755); chmodSync(fileB, 0o755);
  utimesSync(fileA, 50, 60); utimesSync(fileB, 500, 600);
  const oldMask = process.umask(0o077);
  let one, two;
  try {
    one = runAction('pack', { directory: first, archive: join(root, 'one.tar') }, { workspace: root });
    process.umask(0o022);
    two = runAction('pack', { directory: second, archive: join(root, 'two.tar') }, { workspace: root });
  } finally { process.umask(oldMask); }
  assert.equal(one.status, 0, one.results[0].stderr);
  assert.equal(one.outputs.sha256, two.outputs.sha256);
  const extractors = ['tar'];
  if (spawnSync('bsdtar', ['--version']).status === 0) extractors.push('bsdtar');
  for (const [index, extractor] of extractors.entries()) {
    const extracted = join(root, `extract-${index}`); mkdirSync(extracted);
    const tar = spawnSync(extractor, ['-xf', join(root, 'one.tar'), '-C', extracted]);
    assert.equal(tar.status, 0, tar.stderr.toString());
    assert.equal(readFileSync(join(extracted, 'a'.repeat(120)), 'utf8'), `bytes:${'a'.repeat(120)}`);
    assert.equal(readFileSync(join(extracted, 'é'.repeat(55)), 'utf8'), `bytes:${'é'.repeat(55)}`);
  }
  writeFileSync(fileB, 'changed');
  const changed = runAction('pack', { directory: second, archive: join(root, 'three.tar') }, { workspace: root });
  assert.notEqual(changed.outputs.sha256, two.outputs.sha256);
  chmodSync(fileB, 0o644);
  const modeChanged = runAction('pack', { directory: second, archive: join(root, 'four.tar') }, { workspace: root });
  assert.notEqual(modeChanged.outputs.sha256, changed.outputs.sha256);
});

test('prepare-tools verifies every copied archive before extracting any', t => {
  const root = workspace();
  t.after(() => clean(root));
  const source = join(root, 'source'); mkdirSync(source); writeFileSync(join(source, 'tool'), 'tool');
  const archive = join(root, 'tool.tar');
  const packed = runAction('pack', { directory: source, archive }, { workspace: root });
  assert.equal(packed.status, 0, packed.results[0].stderr);
  const prepared = runAction('prepare-tools', { archives: `${packed.outputs.sha256}  ${archive}`, directory: join(root, 'tools') }, { workspace: root });
  assert.equal(prepared.status, 0, prepared.results[0].stderr);
  assert.equal(readFileSync(join(root, 'tools/tool.tar/tool'), 'utf8'), 'tool');
  writeFileSync(archive, 'changed');
  const rejected = runAction('prepare-tools', { archives: `${packed.outputs.sha256}  ${archive}`, directory: join(root, 'no-tools') }, { workspace: root });
  assert.equal(rejected.status, 1);
  assert.equal(existsSync(join(root, 'no-tools')), false);
  const goodArchive = join(root, 'good.tar');
  const good = runAction('pack', { directory: source, archive: goodArchive }, { workspace: root });
  const badArchive = join(root, 'bad.tar'); writeFileSync(badArchive, 'changed');
  const batch = runAction('prepare-tools', {
    archives: `${good.outputs.sha256}  ${goodArchive}\n${packed.outputs.sha256}  ${badArchive}`,
    directory: join(root, 'batch-tools')
  }, { workspace: root });
  assert.equal(batch.status, 1);
  assert.equal(existsSync(join(root, 'batch-tools')), false);
});

test('run-program hides command files, records failures and neutralizes shown workflow commands', t => {
  const root = workspace();
  t.after(() => clean(root));
  const args = join(root, 'args.json'), out = join(root, 'program.out');
  const quietArgs = join(root, 'quiet.json'); writeFileSync(quietArgs, '["-e","process.stdout.write(\'quiet\')"]');
  const quiet = runAction('run-program', { program: 'node', 'args-file': quietArgs, 'timeout-seconds': '1', 'output-file': join(root, 'quiet.out') }, { workspace: root });
  assert.equal(quiet.status, 0, quiet.results[0].stderr);
  assert.equal(quiet.results[0].stdout, 'exit-status=0 timed-out=false\n');
  assert.equal(readFileSync(join(root, 'quiet.out'), 'utf8'), 'quiet');
  writeFileSync(args, JSON.stringify(['-e', "process.stdout.write([process.env.GITHUB_OUTPUT,process.env.GITHUB_ENV,process.env.INPUT_PROGRAM].join('|')+'\\n::warning::captured')"]));
  const shown = runAction('run-program', {
    program: 'node', 'args-file': args, 'timeout-seconds': '1', 'output-file': out, 'show-output': 'true'
  }, { workspace: root, env: { GITHUB_OUTPUT: join(root, 'outer-output'), GITHUB_ENV: join(root, 'outer-env') } });
  assert.equal(shown.status, 0, shown.results[0].stderr);
  assert.match(readFileSync(out, 'utf8'), /^\|\|\n::warning::captured$/);
  assert.match(shown.results[0].stdout, /::stop-commands::[0-9a-f]+/);
  assert.match(shown.results[0].stdout, /\n::[0-9a-f]{32}::\nexit-status=0 timed-out=false\n$/);
  const failedArgs = join(root, 'fail.json'), failedOut = join(root, 'fail.out');
  writeFileSync(failedArgs, '["-e","process.exit(7)"]');
  const failed = runAction('run-program', { program: 'node', 'args-file': failedArgs, 'timeout-seconds': '1', 'output-file': failedOut }, { workspace: root });
  assert.equal(failed.status, 1);
  assert.equal(failed.steps.program['exit-status'], '7');
  assert.equal(failed.steps.program['timed-out'], 'false');
  const allowed = runAction('run-program', { program: 'node', 'args-file': failedArgs, 'timeout-seconds': '1', 'output-file': join(root, 'allowed.out'), 'allow-failure': 'true' }, { workspace: root });
  assert.equal(allowed.status, 0);
  assert.equal(allowed.steps.program['exit-status'], '7');
  const malformed = join(root, 'bad.json'); writeFileSync(malformed, '{');
  assert.equal(runAction('run-program', { program: 'node', 'args-file': malformed, 'timeout-seconds': '1', 'output-file': join(root, 'bad.out') }, { workspace: root }).status, 1);
});

test('run-program timeout kills a grandchild process group', t => {
  const root = workspace();
  t.after(() => clean(root));
  const script = join(root, 'hang.mjs'), tick = join(root, 'tick');
  const childCode = `process.on('SIGTERM',()=>{});setInterval(()=>require('node:fs').appendFileSync(${JSON.stringify(tick)},'x'),100)`;
  writeFileSync(script, `import { spawn } from 'node:child_process';\nprocess.on('SIGTERM',()=>{});\nspawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'});\nsetInterval(()=>{},1000);\n`);
  const args = join(root, 'hang.json'); writeFileSync(args, JSON.stringify([script]));
  const result = runAction('run-program', { program: 'node', 'args-file': args, 'timeout-seconds': '1', 'output-file': join(root, 'hang.out') }, { workspace: root, shellTimeout: 12000 });
  assert.equal(result.status, 1);
  assert.equal(result.steps.program['exit-status'], '124', JSON.stringify(result.results));
  assert.equal(result.steps.program['timed-out'], 'true');
  const before = existsSync(tick) ? readFileSync(tick, 'utf8').length : 0;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const after = existsSync(tick) ? readFileSync(tick, 'utf8').length : 0;
  assert.equal(after, before);
});

test('store and fetch verify digests and leave no target on a mismatch', t => {
  const root = workspace();
  t.after(() => clean(root));
  const archive = join(root, 'artifact.tar'); writeFileSync(archive, 'payload');
  const digest = sha('payload'), ctx = { workspace: root, artifacts: new Map() };
  const stored = runAction('store', { name: 'payload', archive, sha256: digest }, ctx);
  assert.equal(stored.status, 0, stored.results[0].stderr);
  const fetched = runAction('fetch', { name: 'payload', archive: join(root, 'fetched.tar'), sha256: digest }, ctx);
  assert.equal(fetched.status, 0, fetched.results.map(row => row.stderr).join('\n'));
  assert.equal(readFileSync(join(root, 'fetched.tar'), 'utf8'), 'payload');
  writeFileSync(archive, 'changed');
  assert.equal(runAction('store', { name: 'bad', archive, sha256: digest }, ctx).status, 1);
  const target = join(root, 'refused.tar');
  const refused = runAction('fetch', { name: 'payload', archive: target, sha256: 'f'.repeat(64) }, ctx);
  assert.equal(refused.status, 1);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(refused.downloads[0]), false);
});

test('debug failures never print file, argument, malformed JSON or token canaries', t => {
  const root = workspace();
  t.after(() => clean(root));
  const canaries = Array.from({ length: 8 }, () => randomBytes(18).toString('hex'));
  const repo = makeRepo(root, { 'secret.txt': canaries[0] });
  const outputs = [];
  outputs.push(runAction('checkout', { commit: 'f'.repeat(40), directory: 'wrong' }, {
    ...debug, workspace: root, github: { token: canaries[7] },
    env: { ...debug.env, GITHUB_SERVER_URL: `file://${root}`, GITHUB_REPOSITORY: 'owner/repo.git' }
  }));
  const dir = join(root, 'digest'); mkdirSync(dir); writeFileSync(join(dir, 'file'), canaries[0]);
  const list = join(root, 'digest.sha'); writeFileSync(list, `${sha(canaries[0])}  file\n`);
  outputs.push(runAction('check-digests', { directory: dir, list, 'list-sha256': canaries[1] }, { ...debug, workspace: root }));
  const archive = join(root, 'canary.tar'); writeFileSync(archive, canaries[2]);
  outputs.push(runAction('prepare-tools', { archives: `${'0'.repeat(64)}  ${archive}`, directory: join(root, 'tools') }, { ...debug, workspace: root }));
  const args = join(root, 'args.json'); writeFileSync(args, JSON.stringify(['-e', `console.log('${canaries[4]}');process.exit(3)`, canaries[3]]));
  outputs.push(runAction('run-program', { program: 'node', 'args-file': args, 'timeout-seconds': '1', 'output-file': join(root, 'run.out') }, { ...debug, workspace: root }));
  assert.match(readFileSync(join(root, 'run.out'), 'utf8'), new RegExp(canaries[4]));
  const nul = join(root, 'nul.json'); writeFileSync(nul, JSON.stringify([canaries[3] + '\0']));
  outputs.push(runAction('run-program', { program: 'node', 'args-file': nul, 'timeout-seconds': '1', 'output-file': join(root, 'nul.out') }, { ...debug, workspace: root }));
  assert.equal(outputs.at(-1).status, 1);
  const malformed = join(root, 'malformed.json'); writeFileSync(malformed, `{${canaries[3]}`);
  outputs.push(runAction('run-program', { program: 'node', 'args-file': malformed, 'timeout-seconds': '1', 'output-file': join(root, 'malformed.out') }, { ...debug, workspace: root }));
  const packedSource = join(root, 'pack-source'); mkdirSync(packedSource); writeFileSync(join(packedSource, 'payload'), canaries[5]);
  outputs.push(runAction('pack', { directory: packedSource, archive: join(root, 'canary-pack.tar') }, { ...debug, workspace: root }));
  outputs.push(runAction('store', { name: 'bad', archive, sha256: 'f'.repeat(64) }, { ...debug, workspace: root }));
  const artifactContext = { ...debug, workspace: root, artifacts: new Map([['canary', { name: 'canary', bytes: Buffer.from(canaries[6]) }]]) };
  outputs.push(runAction('fetch', { name: 'canary', archive: join(root, 'fetch-canary.tar'), sha256: '0'.repeat(64) }, artifactContext));
  const text = outputs.flatMap(item => item.results).map(item => item.stdout + item.stderr).join('\n');
  for (const canary of canaries) assert.equal(text.includes(canary), false);
});

test('the digest list matches the actions folder, and a change or an extra file is refused', t => {
  const root = workspace();
  t.after(() => clean(root));
  const directory = join(root, 'actions');
  cpSync('actions', directory, { recursive: true });
  const run = () => runAction('check-digests', { directory, list: 'actions/FILES.sha256' }, { workspace: root });
  assert.equal(run().status, 0);
  writeFileSync(join(directory, 'extra.txt'), 'extra');
  assert.match(run().results[0].stderr, /extra\.txt: extra file/);
  rmSync(join(directory, 'extra.txt'));
  writeFileSync(join(directory, 'README.md'), 'changed');
  assert.match(run().results[0].stderr, /README\.md: changed file/);
});

test('action file digest list is current', () => {
  const result = spawnSync(process.execPath, ['scripts/action-files.mjs'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^[0-9a-f]{64}$/);
});
