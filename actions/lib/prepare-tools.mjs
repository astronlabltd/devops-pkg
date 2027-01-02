import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Failure, digestFile, input, inputPath, output, safeName, runMain } from './common.mjs';

runMain(() => {
  const destination = inputPath(input('directory'));
  const list = input('archives').split('\n').filter((line, index, rows) => line || index < rows.length - 1);
  if (!list.length) throw new Failure('Archive list is empty');
  const items = [];
  const names = new Set();
  for (const row of list) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(row);
    if (!match || !safeName(match[2])) throw new Failure('Malformed archive list');
    const name = basename(match[2]);
    if (!name || name === '.' || name === '..' || !safeName(name)) throw new Failure('Unsafe archive name');
    if (names.has(name)) throw new Failure('Duplicate archive name');
    names.add(name);
    items.push({ digest: match[1], path: inputPath(match[2]), name });
  }
  if (existsSync(destination)) {
    let info;
    try { info = lstatSync(destination); } catch { throw new Failure('Destination is unavailable'); }
    if (!info.isDirectory() || readdirSync(destination).length) throw new Failure('Destination is not empty');
  }
  const privateDir = mkdtempSync(join(tmpdir(), 'action-tools-'));
  let destinationCreated = false;
  try {
    for (const [index, item] of items.entries()) {
      if (!existsSync(item.path) || !lstatSync(item.path).isFile()) throw new Failure(`Archive ${item.name} is missing`);
      const copy = join(privateDir, `archive-${index}`);
      copyFileSync(item.path, copy);
      if (digestFile(copy) !== item.digest) throw new Failure(`Archive ${item.name} digest mismatch`);
      item.copy = copy;
    }
    mkdirSync(destination, { recursive: true });
    destinationCreated = true;
    const tarEnv = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: privateDir, LC_ALL: 'C' };
    for (const item of items) {
      const target = join(destination, item.name);
      mkdirSync(target);
      const result = spawnSync('tar', ['-xf', item.copy, '-C', target, '--no-same-owner'], {
        env: tarEnv, stdio: 'ignore'
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Failure(`tar failed for ${item.name} with status ${result.status ?? 1}`);
      console.log(`sha256=${item.digest} ${item.name}`);
    }
    output('directory', resolve(destination));
  } catch (error) {
    if (destinationCreated) rmSync(destination, { recursive: true, force: true });
    throw error;
  } finally { rmSync(privateDir, { recursive: true, force: true }); }
});
