import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { lintFile } from '../scripts/hub-lint.mjs';

const expectations = {
  'id-token': 'only contents', secrets: 'access secrets', bracket: 'access secrets',
  runner: 'requires ubuntu', checkout: 'no checkout', caller: 'caller path',
  node: 'caller path', 'npm-install': '--ignore-scripts', 'npm-ci': '--ignore-scripts',
  pnpm: '--ignore-scripts', lifecycle: 'caller path', config: 'hub config',
  wrangler: '--no-bundle', unpinned: 'pin action', comment: 'version comment',
  unknown: 'allowlisted', local: 'no checkout'
};
for (const dir of readdirSync('tests/fixtures/lint')) {
  for (const name of readdirSync('tests/fixtures/lint/' + dir)) {
    test('lint ' + dir + ' ' + name, () => {
      const file = 'tests/fixtures/lint/' + dir + '/' + name;
      const errors = lintFile(file, readFileSync(file, 'utf8'));
      if (dir === 'pass') assert.deepEqual(errors, []);
      else assert.ok(errors.some(e => e.includes(expectations[dir])), errors.join('\n'));
      const cli = spawnSync(process.execPath, ['scripts/hub-lint.mjs', file]);
      assert.equal(cli.status, dir === 'pass' ? 0 : 1);
    });
  }
}

test('live workflows pass and embedded schema cannot silently diverge', () => {
  const lint = spawnSync(process.execPath, ['scripts/hub-lint.mjs']);
  assert.equal(lint.status, 0, lint.stderr.toString());
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.match(lintFile('release.yml', release.replace('0,50', '0,51')).join(), /schema drift/);
});
