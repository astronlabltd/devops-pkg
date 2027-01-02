import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('self-test helper modes work with only the variables each step sets', () => {
  const root = mkdtempSync(join(tmpdir(), 'action-workflow-'));
  const readme = join(root, 'source', 'actions', 'README.md');
  const archive = join(root, 'packed.tar');
  const run = (mode, env) => {
    const { PATH } = process.env;
    const result = spawnSync(process.execPath, ['tests/action-workflow.mjs', mode],
      { encoding: 'utf8', env: { PATH, RUNNER_TEMP: root, ...env } });
    assert.equal(result.status, 0, mode + ': ' + result.stderr);
  };
  try {
    mkdirSync(join(root, 'source', 'actions'), { recursive: true });
    writeFileSync(readme, 'original');
    writeFileSync(archive, 'tar');
    run('change-archive', { ARCHIVE: archive });
    assert.equal(readFileSync(join(root, 'changed.tar'), 'utf8'), 'tarchanged');
    const source = { SOURCE_DIR: join(root, 'source') };
    run('save', source);
    run('change', source);
    assert.notEqual(readFileSync(readme, 'utf8'), 'original');
    run('restore', source);
    assert.equal(readFileSync(readme, 'utf8'), 'original');
    run('extra', source);
    assert.ok(existsSync(join(root, 'source', 'actions', 'extra.txt')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
