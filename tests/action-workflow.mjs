import { appendFileSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = process.env.SOURCE_DIR;
const target = join(source, 'actions', 'README.md');
const backup = join(process.env.RUNNER_TEMP, 'actions-readme.backup');
switch (process.argv[2]) {
  case 'save': copyFileSync(target, backup); break;
  case 'change': appendFileSync(target, '\nchanged for action self-test\n'); break;
  case 'restore': copyFileSync(backup, target); rmSync(backup); break;
  case 'extra': writeFileSync(join(source, 'actions', 'extra.txt'), 'extra'); break;
  case 'change-archive': {
    const changed = join(process.env.RUNNER_TEMP, 'changed.tar');
    copyFileSync(process.env.ARCHIVE, changed);
    appendFileSync(changed, 'changed');
    break;
  }
  default: process.exitCode = 1;
}
