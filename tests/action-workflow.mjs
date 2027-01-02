import { appendFileSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only some modes get SOURCE_DIR, so build its paths when a mode needs them.
const source = name => join(process.env.SOURCE_DIR, 'actions', name);
const backup = join(process.env.RUNNER_TEMP, 'actions-readme.backup');
switch (process.argv[2]) {
  case 'save': copyFileSync(source('README.md'), backup); break;
  case 'change': appendFileSync(source('README.md'), '\nchanged for action self-test\n'); break;
  case 'restore': copyFileSync(backup, source('README.md')); rmSync(backup); break;
  case 'extra': writeFileSync(source('extra.txt'), 'extra'); break;
  case 'change-archive': {
    const changed = join(process.env.RUNNER_TEMP, 'changed.tar');
    copyFileSync(process.env.ARCHIVE, changed);
    appendFileSync(changed, 'changed');
    break;
  }
  default: process.exitCode = 1;
}
