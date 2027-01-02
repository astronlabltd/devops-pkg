import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { lintFile } from '../scripts/hub-lint.mjs';
import { parseWorkflow } from '../scripts/workflow-yaml.mjs';

const expectations = {
  tojson: 'access secrets', 'shell-leak': 'caller path', 'job-permissions': 'job-level',
  'missing-permissions': 'top-level permissions', defaults: 'context: defaults',
  'release-token': 'id-token disabled', 'bad-hub-ref': '40-character SHA', env: 'unsafe release env',
  'java-tool-options': 'unsafe release env key JAVA_TOOL_OPTIONS',
  'jdk-java-options': 'unsafe release env key JDK_JAVA_OPTIONS',
  'java-options': 'unsafe release env key _JAVA_OPTIONS',
  'npm-config': 'unsafe release env key npm_config_prefix',
  'npm-config-upper': 'unsafe release env key NPM_CONFIG_USERCONFIG',
  'download-hub': 'download path', 'late-download': 'download before hub checkout',
  'upload-workspace': 'upload path',
  'no-shell': 'explicit shell', 'other-shell': 'explicit shell', 'wrong-prefix': '--prefix',
  'old-install': 'require npm ci', 'no-checkout': 'pinned hub checkout',
  'id-token': 'only contents', secrets: 'access secrets', bracket: 'access secrets',
  runner: 'requires ubuntu', checkout: 'no checkout', caller: 'caller path',
  node: 'caller path', 'npm-install': '--ignore-scripts', 'npm-ci': '--ignore-scripts',
  pnpm: '--ignore-scripts', lifecycle: 'caller path', config: 'hub config',
  wrangler: '--no-bundle', unpinned: 'pin action', comment: 'version comment',
  unknown: 'allowlisted', local: 'no checkout',
  'agentsecret-secrets': 'may not access secrets', 'agentsecret-shape': 'reviewed OIDC job'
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

const release = readFileSync('.github/workflows/release.yml', 'utf8');
const build = readFileSync('.github/workflows/build.yml', 'utf8');

test('live workflows pass without OIDC permissions', () => {
  const lint = spawnSync(process.execPath, ['scripts/hub-lint.mjs']);
  assert.equal(lint.status, 0, lint.stderr.toString());
  for (const permission of ['write-all', '\n  id-token: write']) {
    const changed = release.replace('permissions:\n  contents: read', 'permissions: ' + permission);
    assert.match(lintFile('release.yml', changed).join(), /id-token disabled/);
  }
  for (const file of ['.github/workflows/release.yml', '.github/workflows/self-test.yml', 'templates/release.yml'])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /id-token/i);
});

test('composite actions use constant scripts and only pinned artifact actions', () => {
  const files = ['checkout', 'check-digests', 'prepare-tools', 'run-program', 'pack', 'store', 'fetch']
    .map(name => `actions/${name}/action.yml`);
  for (const file of files) assert.deepEqual(lintFile(file, readFileSync(file, 'utf8')), [], file);
  const storeFile = 'actions/store/action.yml';
  const store = readFileSync(storeFile, 'utf8');
  assert.match(lintFile(storeFile, store.replace('shell: bash', 'shell: sh')).join(), /shell: bash/);
  assert.match(lintFile(storeFile, store.replace('run: node "$GITHUB_ACTION_PATH/../lib/store.mjs"', 'run: node bad.mjs')).join(), /constant library command/);
  assert.match(lintFile(storeFile, store.replace('INPUT_ARCHIVE:', 'ARCHIVE_PATH:')).join(), /INPUT_ env values/);
  assert.match(lintFile(storeFile, store.replace('cf430e030ddbb5b0abf93d22962f4752f3646cd9', 'v7')).join(), /pinned artifact actions/);
  assert.match(lintFile(storeFile, store.replace(' # v7.0.2', '')).join(), /version comments/);
  assert.match(lintFile(storeFile, store.replace('description: Verify an archive and upload it as a workflow artifact', 'description: Verify an archive\nsecrets: forbidden')).join(), /may not use secrets/);
  assert.match(lintFile(storeFile, store.replace('${{ inputs.sha256 }}', '${{ secrets.KEY }}')).join(), /may not use secrets/);
  const digestFile = 'actions/check-digests/action.yml';
  const digest = readFileSync(digestFile, 'utf8').replace('description: Directory to check', 'description: Directory to check\n    default: ${{ github.token }}');
  assert.match(lintFile(digestFile, digest).join(), /github.token is allowed only/);
});

test('fetch limits conditions, download inputs and wait step positions', () => {
  const file = 'actions/fetch/action.yml';
  const fetch = readFileSync(file, 'utf8');
  assert.deepEqual(lintFile(file, fetch), []);
  const wrongIf = fetch.replace("if: steps.wait-1.outputs.look == 'true'", 'if: always()');
  assert.ok(lintFile(file, wrongIf).some(error => /if|condition/.test(error)), 'wrong fetch condition');
  const extraInput = fetch.replace('        merge-multiple: true', '        merge-multiple: true\n        github-token: ${{ github.token }}');
  assert.ok(lintFile(file, extraInput).some(error => /exactly pattern|exact condition/.test(error)), 'extra download input');
  const missingSkip = fetch.replace(/        skip-decompress: \$\{\{ inputs\.allow-unknown-sha256 \}\}\n/, '');
  assert.ok(lintFile(file, missingSkip).some(error => /exactly pattern/.test(error)), 'missing skip-decompress');
  const changedSkip = fetch.replace('skip-decompress: ${{ inputs.allow-unknown-sha256 }}', 'skip-decompress: true');
  assert.ok(lintFile(file, changedSkip).some(error => /exactly pattern/.test(error)), 'changed skip-decompress');
  const start = fetch.indexOf('    - id: wait-1\n');
  const nextDownload = fetch.indexOf("    - if: steps.wait-1.outputs.look == 'true'\n", start);
  assert.ok(start >= 0 && nextDownload > start);
  const missingWait = fetch.slice(0, start) + fetch.slice(nextDownload);
  assert.ok(lintFile(file, missingWait).some(error => /wait|number|sequence/.test(error)), 'missing wait step');
  const storeFile = 'actions/store/action.yml';
  const store = readFileSync(storeFile, 'utf8').replace('    - uses: actions/upload-artifact', '    - if: always()\n      uses: actions/upload-artifact');
  assert.ok(lintFile(storeFile, store).some(error => /if is allowed/.test(error)), 'if on another action');
});

test('only the reviewed AgentSecret job may request OIDC, pinned to the release HUB_REF', () => {
  const agentsecret = readFileSync('.github/workflows/agentsecret.yml', 'utf8');
  assert.deepEqual(lintFile('agentsecret.yml', agentsecret), []);
  assert.equal(parseWorkflow(agentsecret).root.env.HUB_REF, parseWorkflow(release).root.env.HUB_REF);
  for (const [from, to] of [
    ['id-token: write', 'id-token: write\n      packages: read'],
    ['permissions:\n  contents: read', 'permissions:\n  contents: read\n  id-token: write'],
    ['node "$GITHUB_WORKSPACE/hub/deploy/agentsecret.mjs"', 'node "$GITHUB_WORKSPACE/hub/deploy/agentsecret.mjs"\n          bash scripts/ci.sh'],
    ['CHECKS: ${{ inputs.checks }}', 'CHECKS: ${{ inputs.checks }}\n          NODE_OPTIONS: --require=x'],
    ['ref: ${{ env.HUB_REF }}', 'ref: main'],
    ["github.event_name == 'workflow_dispatch' ||", "github.event_name == 'pull_request' ||"],
    ['runs-on: ubuntu-24.04', 'runs-on: [self-hosted]'],
    ["if: always() && runner.environment == 'github-hosted'", 'if: false'],
    ['        required: true', '        required: true\n    secrets:\n      TOKEN:\n        required: false']
  ]) {
    const changed = agentsecret.replace(from, to);
    assert.notEqual(changed, agentsecret, to);
    assert.ok(lintFile('agentsecret.yml', changed).length, to);
  }
  for (const file of ['release.yml', 'build.yml']) {
    const text = file === 'release.yml' ? release : build;
    assert.ok(lintFile(file, text.replace('permissions:\n  contents: read', 'permissions:\n  contents: read\n  id-token: write')).length, file);
  }
});

test('the Play job holds OIDC and no secrets, pinned to the release HUB_REF', () => {
  const play = readFileSync('.github/workflows/play.yml', 'utf8');
  assert.deepEqual(lintFile('play.yml', play), []);
  assert.equal(parseWorkflow(play).root.env.HUB_REF, parseWorkflow(release).root.env.HUB_REF);
  for (const [from, to] of [
    ['default: draft', 'default: completed'],
    ['default: internal', 'default: production'],
    ['type: boolean\n        required: false\n        default: false', 'type: boolean\n        required: false\n        default: true'],
    ['        type: string\n        required: true\n      gcp-workload', "        type: string\n        required: false\n        default: com.example.app\n      gcp-workload"],
    ['id-token: write', 'id-token: write\n      packages: read'],
    ['node "$GITHUB_WORKSPACE/hub/deploy/play.mjs"', 'node "$GITHUB_WORKSPACE/hub/deploy/play.mjs"\n          bash scripts/ci.sh'],
    ['ref: ${{ env.HUB_REF }}', 'ref: main'],
    ["github.event_name == 'workflow_dispatch' ||", "github.event_name == 'pull_request' ||"],
    ['runs-on: ubuntu-24.04', 'runs-on: [self-hosted]'],
    ['NOTES: ${{ inputs.release-notes }}', 'NOTES: ${{ secrets.TOKEN }}']
  ]) {
    const changed = play.replace(from, to);
    assert.notEqual(changed, play, to);
    assert.ok(lintFile('play.yml', changed).length, to);
  }
});

test('build requires exactly contents read and rejects the entire secrets context', () => {
  for (const replacement of ['contents: write', 'issues: read', 'contents: read\n  packages: read'])
    assert.match(lintFile('build.yml', build.replace('contents: read', replacement)).join(), /only contents/);
  for (const expression of ['SECRETS', 'toJson(Secrets)', "contains(secrets, 'KEY')"])
    assert.match(lintFile('build.yml', build.replace('inputs.runner', expression)).join(), /access secrets/);
});

test('release rejects unsafe env at workflow, job and step scope', () => {
  for (const key of [
    'BASH_ENV', 'ENV', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_LIBRARY_PATH', 'PYTHON', 'pythonpath',
    'Java_Tool_Options', 'jdk_java_options', '_Java_Options', 'Npm_Config_', 'nPm_cOnFiG_cache'
  ]) {
    for (const [anchor, indent] of [['  HUB_REF:', 2], ['    runs-on:', 6], ['          HOST:', 10]]) {
      const env = (indent === 6 ? '    env:\n' : '') + ' '.repeat(indent) + "'" + key + "': bad\n";
      const errors = lintFile('release.yml', release.replace(anchor, env + anchor));
      assert.match(errors.join(), /unsafe release env/, key + ' at ' + indent);
    }
  }
});

test('hub uploads expire after 3 days', () => {
  for (const name of ['build.yml', 'release.yml']) {
    const { jobs } = parseWorkflow(readFileSync('.github/workflows/' + name, 'utf8')).root;
    const uploads = Object.values(jobs).flatMap(job => job.steps ?? [])
      .filter(step => step.uses?.startsWith('actions/upload-artifact@'));
    assert.ok(uploads.length, name);
    for (const step of uploads) assert.equal(Number(step.with['retention-days']), 3, name);
  }
});

test('build uploads by default and hides the artifact name when upload is off', () => {
  const { on, jobs } = parseWorkflow(readFileSync('.github/workflows/build.yml', 'utf8')).root;
  assert.equal(String(on.workflow_call.inputs['upload-artifact'].default), 'true');
  assert.equal(jobs.build.outputs['artifact-name'], "${{ inputs.upload-artifact && steps.pack.outputs.name || '' }}");
  const upload = jobs.build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.equal(upload.if, 'inputs.upload-artifact');
  assert.equal(upload['continue-on-error'], undefined);
});

test('release keeps all artifact paths outside the workspace', () => {
  const incoming = '${{ runner.temp }}/incoming';
  const signed = '${{ runner.temp }}/delivery/signed.aab';
  for (const path of ['hub/deploy', './dist', '${{ github.workspace }}/dist', '${{ runner.temp }}/../hub',
    '${{ runner.temp }}/${{ inputs.artifact-name }}', '|\n            ' + signed + '\n            hub/deploy']) {
    for (const original of [incoming, signed]) {
      const changed = release.replace('path: ' + original, 'path: ' + path);
      assert.match(lintFile('release.yml', changed).join(), /artifact .*path/, path);
    }
  }
  for (const path of ['', 'path: ' + incoming + '/extra', 'path: ${{runner.temp}}/incoming']) {
    const changed = release.replace('path: ' + incoming, path);
    assert.match(lintFile('release.yml', changed).join(), /download path/);
  }
});

test('release checks each run independently and rejects ambiguous YAML', () => {
  const leak = readFileSync('tests/fixtures/lint/shell-leak/release.yml', 'utf8');
  const errors = lintFile('release.yml', leak);
  assert.match(errors.join(), /step 1: .*explicit shell/);
  assert.match(errors.join(), /step 2: .*explicit shell/);
  assert.match(errors.join(), /caller path/);
  const valid = leak.replace('python3 -I {0}', 'bash').replace('bash scripts/deploy.sh', 'exit 1\n        shell: bash');
  assert.deepEqual(lintFile('release.yml', valid), []);
  for (const change of [
    'shell: bash\n        shell: sh', 'shell: &other bash', 'shell: *other',
    'shell: bash\n        env: { BASH_ENV: bad }', 'shell: bash\n        env: ${{ inputs.env }}',
    'shell: bash\n       run: exit 1', 'shell: bash\n        Run: exit 1'
  ]) assert.ok(lintFile('release.yml', valid.replace('shell: bash', change)).length, change);
});

test('release checkout and installation are bound to the hub pin', () => {
  for (const [from, to] of [
    ['repository: astronlabltd/devops-pkg', 'repository: ${{ github.repository }}'],
    ['ref: ${{ env.HUB_REF }}', 'ref: main'],
    ['path: hub', 'path: other'],
    ['persist-credentials: false', 'persist-credentials: true'],
    ['    runs-on:', '    env:\n      HUB_REF: ' + 'a'.repeat(40) + '\n    runs-on:'],
    ['  HUB_REF:', '  OTHER_REF:'],
    ['      - uses: actions/checkout', '      - if: false\n        uses: actions/checkout'],
    ['npm ci --ignore-scripts', 'npm ci'],
    ['npm ci --ignore-scripts --prefix "$GITHUB_WORKSPACE/hub/deploy/wrangler"', 'exit 1'],
    ['hub/deploy/wrangler/node_modules', 'caller/node_modules']
  ]) {
    const errors = lintFile('release.yml', release.replace(from, to));
    assert.match(errors.join(), /HUB_REF|require npm ci|hub config/, to);
  }
});

test('release enforces D1 opt-in, pinned commands, secret scopes and smoke order', () => {
  for (const [from, to] of [
    ['default: false', 'default: true'],
    ['BACKUP_ENCRYPTION_KEY:\n        required: false', 'BACKUP_ENCRYPTION_KEY:\n        required: true'],
    ['${{ inputs.allow-destructive }}', 'true'],
    ["if: steps.verify.outputs.backup_bucket != ''", 'if: false'],
    ['- id: verify', '- id: verify\n        continue-on-error: true'],
    ['- id: verify', '- id: verify\n        if: false'],
    ['- name: Migrate D1', '- name: Migrate D1\n        continue-on-error: true'],
    ['hub/scripts/release-d1.mjs', 'caller/scripts/release-d1.mjs'],
    ['.bin:$PATH', '.bin:./bin:$PATH'],
    ['  HUB_REF:', '  TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n  HUB_REF:'],
    ['          HOST:', '          KEY: ${{ secrets.BACKUP_ENCRYPTION_KEY }}\n          HOST:'],
    ['          SMOKE_URL:', '          SECRET: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n          SMOKE_URL:'],
    ['${{ steps.verify.outputs.expect_status }}', '200'],
    ['curl --disable', 'curl --location'],
    ["if: steps.verify.outputs.smoke_url != ''", 'if: always()']
  ]) {
    const changed = release.replace(from, to);
    assert.notEqual(changed, release);
    assert.ok(lintFile('release.yml', changed).length, to);
  }
  for (const [start, end] of [['Migrate D1', 'Deploy prebuilt Worker'], ['Smoke test Worker', 'Sign and verify AAB']]) {
    const block = release.slice(release.indexOf('      - name: ' + start), release.indexOf('      - name: ' + end));
    const without = release.replace(block, '');
    assert.ok(lintFile('release.yml', without).length);
    assert.ok(lintFile('release.yml', without.replace('      - name: Install hub Wrangler', block + '      - name: Install hub Wrangler')).length);
  }
});
