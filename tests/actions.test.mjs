import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { git, makeRepo, runAction, workspace } from './actions-harness.mjs';
import { parseWorkflow } from '../scripts/workflow-yaml.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const debug = { env: { RUNNER_DEBUG: '1', ACTIONS_STEP_DEBUG: 'true' } };
const clean = root => rmSync(root, { recursive: true, force: true });

function historyRepo(root) {
  const repo = makeRepo(root);
  const first = repo.commit;
  for (const content of ['second\n', 'third\n']) {
    writeFileSync(join(repo.work, 'file.txt'), content);
    git(repo.work, 'add', '-A');
    git(repo.work, 'commit', '-qm', content.trim());
    git(repo.work, 'push', repo.bare, 'HEAD');
  }
  return { ...repo, first, commit: git(repo.work, 'rev-parse', 'HEAD').toString('ascii').trim() };
}

function startGitHttpServer(root, token) {
  const script = join(root, 'git-http-server.mjs');
  writeFileSync(script, `import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
const expected = process.env.EXPECTED_AUTH;
const server = createServer(async (request, response) => {
  if (request.headers.authorization !== expected) { response.writeHead(401); response.end(); return; }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(request.url, 'http://127.0.0.1');
  const child = spawn('git', ['http-backend'], { env: {
    ...process.env, GIT_PROJECT_ROOT: process.env.GIT_PROJECT_ROOT, GIT_HTTP_EXPORT_ALL: '1',
    GIT_PROTOCOL: request.headers['git-protocol'] || '', HTTP_GIT_PROTOCOL: request.headers['git-protocol'] || '', PATH_INFO: url.pathname,
    REQUEST_METHOD: request.method, QUERY_STRING: url.searchParams.toString(),
    CONTENT_TYPE: request.headers['content-type'] || '', CONTENT_LENGTH: String(body.length),
    HTTP_AUTHORIZATION: request.headers.authorization, REMOTE_USER: 'fixture',
    REMOTE_ADDR: '127.0.0.1', SERVER_PROTOCOL: 'HTTP/1.1', GATEWAY_INTERFACE: 'CGI/1.1',
    SERVER_NAME: '127.0.0.1', SERVER_PORT: String(server.address().port)
  }, stdio: ['pipe', 'pipe', 'ignore'] });
  const output = [];
  child.stdout.on('data', chunk => output.push(chunk));
  child.on('error', () => { response.writeHead(500); response.end(); });
  child.on('close', code => {
    const bytes = Buffer.concat(output);
    const split = bytes.indexOf(Buffer.from('\\r\\n\\r\\n'));
    const divider = split < 0 ? bytes.indexOf(Buffer.from('\\n\\n')) : split;
    if (code !== 0 || divider < 0) { response.writeHead(500); response.end(); return; }
    const headerBytes = bytes.subarray(0, divider).toString('latin1');
    const headers = {};
    let status = 200;
    for (const line of headerBytes.split(/\\r?\\n/)) {
      const at = line.indexOf(':');
      if (at < 0) continue;
      const name = line.slice(0, at).trim();
      const value = line.slice(at + 1).trim();
      if (name.toLowerCase() === 'status') status = Number(value.slice(0, 3));
      else headers[name] = value;
    }
    response.writeHead(status, headers);
    response.end(bytes.subarray(divider + (split < 0 ? 2 : 4)));
  });
  child.stdin.end(body);
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
`);
  const expectedAuth = `basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, GIT_PROJECT_ROOT: root, EXPECTED_AUTH: expectedAuth },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverError = '';
  child.stderr.on('data', chunk => { serverError += chunk.toString(); });
  const ready = new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('loopback Git server did not start')), 5000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = /^(\d+)\n/.exec(output);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      if (!output) { clearTimeout(timer); reject(new Error(`loopback Git server exited (${code ?? signal}): ${serverError}`)); }
    });
  });
  return { child, ready };
}

function gitFiles(directory) {
  const files = [];
  function visit(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  visit(directory);
  return files;
}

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

test('checkout can retain shallow or full Git history and selected commits', t => {
  const root = workspace();
  t.after(() => clean(root));
  const repo = historyRepo(root);
  const base = { workspace: root, env: { GITHUB_SERVER_URL: `file://${root}`, GITHUB_REPOSITORY: 'owner/repo.git' } };
  const shallow = runAction('checkout', { commit: repo.commit, directory: 'shallow', 'keep-git': 'true' }, base);
  assert.equal(shallow.status, 0, shallow.results.map(row => row.stderr).join('\n'));
  assert.equal(git(join(root, 'shallow'), 'log', '-1', '--format=%H').toString('ascii').trim(), repo.commit);
  assert.equal(git(join(root, 'shallow'), 'rev-list', '--count', 'HEAD').toString('ascii').trim(), '1');
  assert.equal(git(join(root, 'shallow'), 'status', '--porcelain').length, 0);
  assert.equal(git(join(root, 'shallow'), 'remote').length, 0);

  const selected = runAction('checkout', {
    commit: repo.commit, directory: 'selected', 'keep-git': 'true', 'extra-commits': `\n${repo.first}\n ${repo.first} \n`
  }, base);
  assert.equal(selected.status, 0, selected.results.map(row => row.stderr).join('\n'));
  assert.match(git(join(root, 'selected'), 'show', repo.first).toString('utf8'), /source bytes/);
  assert.equal((selected.results[0].stdout.match(new RegExp(`extra-commit=${repo.first}`, 'g')) || []).length, 1);
  assert.equal(git(join(root, 'selected'), 'remote').length, 0);

  const full = runAction('checkout', { commit: repo.commit, directory: 'full', 'keep-git': 'true', 'extra-commits': 'full' }, base);
  assert.equal(full.status, 0, full.results.map(row => row.stderr).join('\n'));
  assert.equal(git(join(root, 'full'), 'rev-list', '--count', 'HEAD').toString('ascii').trim(), '3');
});

test('checkout rejects invalid extra commit objects and option values with empty destinations', t => {
  const root = workspace();
  t.after(() => clean(root));
  const repo = historyRepo(root);
  const tree = git(repo.work, 'rev-parse', `${repo.commit}^{tree}`).toString('ascii').trim();
  const blob = git(repo.work, 'rev-parse', `${repo.commit}:file.txt`).toString('ascii').trim();
  git(repo.work, 'tag', '-a', 'fixture-tag', '-m', 'fixture', repo.commit);
  git(repo.work, 'push', repo.bare, 'refs/tags/fixture-tag');
  const tag = git(repo.work, 'rev-parse', 'refs/tags/fixture-tag').toString('ascii').trim();
  const base = { workspace: root, env: { GITHUB_SERVER_URL: `file://${root}`, GITHUB_REPOSITORY: 'owner/repo.git' } };
  const cases = [
    { 'keep-git': 'true', 'extra-commits': 'b'.repeat(40) },
    { 'keep-git': 'true', 'extra-commits': tree },
    { 'keep-git': 'true', 'extra-commits': blob },
    { 'keep-git': 'true', 'extra-commits': tag },
    { 'keep-git': 'true', 'extra-commits': repo.first.slice(0, 8) },
    { 'extra-commits': repo.first },
    { 'keep-git': 'yes' },
    { 'keep-git': 'true', 'extra-commits': `private invalid ${'c'.repeat(30)}` }
  ];
  for (const [index, options] of cases.entries()) {
    const directory = `invalid-${index}`;
    mkdirSync(join(root, directory));
    const result = runAction('checkout', { commit: repo.commit, directory, ...options }, base);
    assert.equal(result.status, 1, JSON.stringify(options));
    assert.deepEqual(readdirSync(join(root, directory)), []);
    const text = result.results.map(row => row.stdout + row.stderr).join('\n');
    assert.doesNotMatch(text, /private invalid/);
  }
});

test('checkout ignores a machine Git template', t => {
  const root = workspace();
  t.after(() => clean(root));
  const repo = makeRepo(root, { 'file.txt': 'fixture bytes\n' });
  const template = join(root, 'template');
  mkdirSync(join(template, 'hooks'), { recursive: true });
  writeFileSync(join(template, 'hooks', 'pre-commit'), 'machine hook\n');
  const wrapper = join(root, 'wrapper');
  mkdirSync(wrapper);
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(wrapper, 'git'), `#!/bin/sh\nGIT_TEMPLATE_DIR=${JSON.stringify(template)} exec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(join(wrapper, 'git'), 0o755);
  const result = runAction('checkout', { commit: repo.commit, directory: 'template-checkout', 'keep-git': 'true' }, {
    workspace: root,
    env: {
      PATH: `${wrapper}:${process.env.PATH}`, GITHUB_SERVER_URL: `file://${root}`,
      GITHUB_REPOSITORY: 'owner/repo.git'
    }
  });
  assert.equal(result.status, 0, result.results.map(row => row.stderr).join('\n'));
  assert.equal(existsSync(join(root, 'template-checkout/.git/hooks/pre-commit')), false);
});

test('checkout keeps the token out of Git storage and output', async t => {
  const root = workspace();
  t.after(() => clean(root));
  const token = randomBytes(24).toString('hex');
  const repo = makeRepo(root, { 'file.txt': 'fixture bytes\n' });
  const server = startGitHttpServer(root, token);
  t.after(() => server.child.kill('SIGTERM'));
  const port = await server.ready;
  const result = runAction('checkout', { commit: repo.commit, directory: 'private-checkout', 'keep-git': 'true' }, {
    workspace: root,
    github: { token },
    env: {
      GITHUB_SERVER_URL: `http://127.0.0.1:${port}`, GITHUB_REPOSITORY: 'owner/repo.git'
    }
  });
  assert.equal(result.status, 0, result.results.map(row => row.stderr).join('\n'));
  const gitDir = join(root, 'private-checkout', '.git');
  assert.equal(git(join(root, 'private-checkout'), 'remote').length, 0);
  const tokenBytes = Buffer.from(token);
  const forms = [tokenBytes, Buffer.from(tokenBytes.toString('base64')), Buffer.from(`x-access-token:${token}`).toString('base64')];
  for (const file of gitFiles(gitDir)) {
    const bytes = readFileSync(file);
    for (const form of forms) assert.equal(bytes.includes(form), false, `credential found in ${basename(file)}`);
    if (/\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(file)) {
      const inflated = inflateSync(bytes);
      for (const form of forms) assert.equal(inflated.includes(form), false, `credential found in ${basename(file)} object`);
    }
  }
  const text = result.results.map(row => row.stdout + row.stderr).join('\n');
  for (const form of forms) assert.equal(text.includes(form.toString()), false);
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

test('fetch waits for an artifact that arrives on a later look', t => {
  const root = workspace();
  t.after(() => clean(root));
  const bytes = Buffer.from('arrived later');
  const artifacts = new Map();
  const result = runAction('fetch', {
    name: 'late', sha256: sha(bytes), archive: join(root, 'late.tar'), 'wait-seconds': '1', 'poll-seconds': '5'
  }, {
    workspace: root, artifacts,
    onDownload: count => { if (count === 1) artifacts.set('late', { name: 'late', filename: 'late.tar', bytes }); }
  });
  assert.equal(result.status, 0, result.results.map(row => row.stderr).join('\n'));
  assert.equal(readFileSync(join(root, 'late.tar')).compare(bytes), 0);
  assert.equal(result.steps['wait-1'].look, 'true');
  assert.equal(result.steps['wait-2'].look, 'false');
  assert.equal(existsSync(result.steps.prepare.directory), false);
});

test('fetch times out and removes its temporary directory', t => {
  const root = workspace();
  t.after(() => clean(root));
  const result = runAction('fetch', {
    name: 'missing', sha256: '0'.repeat(64), archive: join(root, 'missing.tar'), 'wait-seconds': '1', 'poll-seconds': '5'
  }, { workspace: root, artifacts: new Map() });
  assert.equal(result.status, 1);
  assert.match(result.results.at(-1).stderr, /No archive arrived in time/);
  assert.equal(existsSync(result.steps.prepare.directory), false);
  assert.equal(existsSync(join(root, 'missing.tar')), false);
});

test('fetch detects a wrong digest after a later look and removes its temporary directory', t => {
  const root = workspace();
  t.after(() => clean(root));
  const bytes = Buffer.from('wrong archive');
  const artifacts = new Map();
  const result = runAction('fetch', {
    name: 'late-bad', sha256: sha(Buffer.from('expected')), archive: join(root, 'bad.tar'),
    'wait-seconds': '1', 'poll-seconds': '5'
  }, {
    workspace: root, artifacts,
    onDownload: count => { if (count === 1) artifacts.set('late-bad', { name: 'late-bad', filename: 'bad.tar', bytes }); }
  });
  assert.equal(result.status, 1);
  assert.match(result.results.at(-1).stderr, /Archive digest mismatch/);
  assert.equal(existsSync(result.steps.prepare.directory), false);
  assert.equal(existsSync(join(root, 'bad.tar')), false);
});

test('fetch rejects malformed digests and invalid or excessive wait settings before download', t => {
  const root = workspace();
  t.after(() => clean(root));
  const cases = [
    { name: 'bad-digest', sha256: 'a'.repeat(63), 'wait-seconds': '1', 'poll-seconds': '5' },
    { name: 'bad-wait', sha256: '0'.repeat(64), 'wait-seconds': '-1' },
    { name: 'fractional-wait', sha256: '0'.repeat(64), 'wait-seconds': '1.5' },
    { name: 'bad-poll', sha256: '0'.repeat(64), 'wait-seconds': '10', 'poll-seconds': '4' },
    { name: 'many-looks', sha256: '0'.repeat(64), 'wait-seconds': '21600', 'poll-seconds': '5' }
  ];
  for (const [index, options] of cases.entries()) {
    let downloads = 0;
    const result = runAction('fetch', { archive: join(root, `invalid-${index}.tar`), ...options }, {
      workspace: root, artifacts: new Map(), onDownload: () => downloads++
    });
    assert.equal(result.status, 1);
    assert.equal(downloads, 0);
    assert.equal(result.steps.prepare.directory ? existsSync(result.steps.prepare.directory) : false, false);
    if (options.name === 'many-looks') assert.match(result.results[0].stderr, /Smallest allowed poll-seconds is 745/);
    if (options.name === 'bad-digest') assert.match(result.results[0].stderr, /SHA-256 is invalid/);
  }
});

test('fetch ignores artifacts with similar names and fetch-wait stops at its deadline', t => {
  const root = workspace();
  t.after(() => clean(root));
  const result = runAction('fetch', {
    name: 'source', sha256: '0'.repeat(64), archive: join(root, 'source.tar')
  }, {
    workspace: root,
    artifacts: new Map([['source-extra', { name: 'source-extra', filename: 'source.tar', bytes: Buffer.from('other') }]])
  });
  assert.equal(result.status, 1);
  assert.match(result.results.at(-1).stderr, /No archive arrived in time/);
  assert.equal(existsSync(result.steps.prepare.directory), false);

  const directory = join(root, 'wait');
  mkdirSync(directory);
  const output = join(root, 'wait.output');
  const wait = spawnSync(process.execPath, ['actions/lib/fetch-wait.mjs'], {
    cwd: process.cwd(), encoding: 'utf8', env: {
      ...process.env, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: output,
      INPUT_DIRECTORY: directory, INPUT_DEADLINE: String(Date.now() - 1), INPUT_POLL: '5'
    }
  });
  assert.equal(wait.status, 0, wait.stderr);
  assert.equal(readFileSync(output, 'utf8'), 'look=false\n');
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

test('pinned artifact action lists match the actions used by store and fetch', () => {
  const expected = new Set();
  for (const action of ['actions/store/action.yml', 'actions/fetch/action.yml']) {
    const steps = parseWorkflow(readFileSync(action, 'utf8')).root.runs.steps;
    for (const step of steps) {
      if (!step.uses) continue;
      const match = /^actions\/(upload-artifact|download-artifact)@([0-9a-f]{40})$/.exec(step.uses);
      assert.ok(match, step.uses);
      expected.add(`${match[1]}-${match[2]}.sha256`);
    }
  }
  const actual = readdirSync('actions/pinned').sort();
  assert.deepEqual(actual, [...expected].sort());
  for (const file of actual) {
    const lines = readFileSync(join('actions/pinned', file), 'utf8').trimEnd().split('\n');
    assert.ok(lines.length > 0, file);
    const names = lines.map(line => {
      const match = /^[0-9a-f]{64}  (.+)$/.exec(line);
      assert.ok(match, `${file}: ${line}`);
      return match[1];
    });
    assert.equal(new Set(names).size, names.length, file);
    assert.deepEqual(names, [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), file);
    assert.ok(names.includes('action.yml'), file);
    assert.ok(names.includes(file.startsWith('upload-artifact-') ? 'dist/upload/index.js' : 'dist/index.js'), file);
  }
});
