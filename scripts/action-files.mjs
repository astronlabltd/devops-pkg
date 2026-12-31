#!/usr/bin/env node
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const entries = [];
function visit(directory) {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name).replaceAll('\\', '/');
    if (path === 'actions/FILES.sha256') continue;
    const info = lstatSync(path);
    if (info.isDirectory()) visit(path);
    else if (info.isFile()) {
      entries.push({ path, digest: createHash('sha256').update(readFileSync(path)).digest('hex') });
    } else throw Error('Unsupported file under actions');
  }
}
visit('actions');
entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
const list = entries.map(item => `${item.digest}  ${item.path.slice('actions/'.length)}`).join('\n') + '\n';
if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--write')) {
  console.error('Usage: node scripts/action-files.mjs [--write]');
  process.exitCode = 2;
} else if (process.argv[2] === '--write') {
  writeFileSync('actions/FILES.sha256', list);
  console.log(createHash('sha256').update(list).digest('hex'));
} else if (readFileSync('actions/FILES.sha256', 'utf8') !== list) {
  console.error('actions/FILES.sha256 is stale');
  process.exitCode = 1;
} else console.log(createHash('sha256').update(list).digest('hex'));
