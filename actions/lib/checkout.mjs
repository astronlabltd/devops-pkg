import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Failure, input, inputPath, output, safeRelativeName, runMain } from './common.mjs';

runMain(() => {
  const commit = input('commit');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Failure('Commit must be 40 lowercase hex characters');
  const keepGitText = process.env.INPUT_KEEP_GIT ?? 'false';
  if (keepGitText !== 'true' && keepGitText !== 'false') throw new Failure('keep-git must be true or false');
  const keepGit = keepGitText === 'true';
  const extraText = process.env.INPUT_EXTRA_COMMITS ?? '';
  const extraCommits = [...new Set(extraText.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
  if (extraCommits.some(id => id !== 'full' && !/^[0-9a-f]{40}$/.test(id)))
    throw new Failure('extra-commits must contain full lowercase commit IDs or full');
  if (extraCommits.length && !keepGit) throw new Failure('extra-commits requires keep-git true');
  const fullHistory = extraCommits.includes('full');
  const extraIds = extraCommits.filter(id => id !== 'full');
  const directory = inputPath(input('directory', '.'));
  const server = process.env.GITHUB_SERVER_URL;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!server || !repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Failure('Calling repository is unavailable');
  let base;
  try { base = new URL(server); } catch { throw new Failure('Calling repository is unavailable'); }
  if (!['https:', 'http:', 'file:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Failure('Calling repository is unavailable');
  const url = server.replace(/\/$/, '') + '/' + repository;
  const token = input('token', '');
  if (existsSync(directory)) {
    let info;
    try { info = readdirSync(directory); } catch { throw new Failure('Directory is not empty'); }
    if (info.length) throw new Failure('Directory is not empty');
  } else mkdirSync(directory, { recursive: true });
  const home = mkdtempSync(join(tmpdir(), 'action-checkout-'));
  const cleanEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1'
  };
  if (token && ['https:', 'http:'].includes(base.protocol)) {
    cleanEnv.GIT_CONFIG_COUNT = '1';
    cleanEnv.GIT_CONFIG_KEY_0 = `http.${server.replace(/\/$/, '')}/.extraheader`;
    cleanEnv.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  const git = (args, label = args[0]) => {
    const result = spawnSync('git', ['-C', directory, ...args], { env: cleanEnv, encoding: null, maxBuffer: 1024 ** 3, stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Failure(`git ${label} failed with status ${result.status ?? 1}`);
    return result.stdout;
  };
  try {
    git(['init', '--quiet', '--template='], 'init');
    git(['config', 'core.hooksPath', '/dev/null'], 'config');
    git(['config', 'core.attributesFile', '/dev/null'], 'config');
    mkdirSync(join(directory, '.git', 'info'), { recursive: true });
    writeFileSync(join(directory, '.git', 'info', 'attributes'), '* -text -eol -ident -filter -working-tree-encoding\n');
    git(['fetch', ...(!fullHistory ? ['--depth=1'] : []), '--no-tags', url, commit, ...extraIds], 'fetch');
    for (const id of extraIds)
      if (git(['cat-file', '-t', id], 'cat-file').toString('ascii').trim() !== 'commit')
        throw new Failure('An extra object is not a commit');
    const tree = git(['ls-tree', '-r', '-z', commit], 'ls-tree').toString('utf8');
    for (const item of tree.split('\0').filter(Boolean)) {
      const tab = item.indexOf('\t');
      const [mode] = item.slice(0, tab).split(' ');
      const name = item.slice(tab + 1);
      if (mode === '160000') throw new Failure('Submodule entries are not allowed');
      if (!safeRelativeName(name)) throw new Failure('Commit contains an unsafe filename');
    }
    git(['checkout', '--quiet', '--detach', commit], 'checkout');
    if (git(['rev-parse', 'HEAD'], 'rev-parse').toString('ascii').trim() !== commit)
      throw new Failure('Checked out commit does not match');
    if (git(['status', '--porcelain', '--ignored', '--untracked-files=all'], 'status').length)
      throw new Failure('Checkout is not clean');
    if (!keepGit) rmSync(join(directory, '.git'), { recursive: true, force: true });
    output('directory', resolve(directory));
    output('commit', commit);
    console.log(`commit=${commit}`);
    for (const id of extraIds) console.log(`extra-commit=${id}`);
  } catch (error) {
    // The folder was empty before, so leave nothing half checked out behind.
    for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true, force: true });
    throw error;
  } finally { rmSync(home, { recursive: true, force: true }); }
});
