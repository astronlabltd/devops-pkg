#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWorkflow } from './workflow-yaml.mjs';

const approved = new Set([
  'actions/checkout', 'actions/download-artifact', 'actions/setup-node', 'actions/upload-artifact',
  'astronlabltd/devops-pkg'
]);

function* workflows(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* workflows(file);
    else if (/\.ya?ml$/.test(file)) yield file;
  }
}

function* actionManifests(dir = 'actions') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* actionManifests(file);
    else if (entry.name === 'action.yml') yield file;
  }
}

// Keep the release shell vocabulary small. In particular, a command with
// additional arguments, redirections, or a second command must be reviewed.
const install = 'npm ci --ignore-scripts --prefix "$GITHUB_WORKSPACE/hub/deploy/wrangler"';
const verify = 'node "$GITHUB_WORKSPACE/hub/deploy/verify.mjs"';
const deploy = '"$GITHUB_WORKSPACE/hub/deploy/wrangler/node_modules/.bin/wrangler" deploy --no-bundle --config wrangler.json --env "$STAGE" >/dev/null 2>&1 || {';
const migrate = [
  'test -x "$GITHUB_WORKSPACE/hub/deploy/wrangler/node_modules/.bin/wrangler"',
  'PATH="$GITHUB_WORKSPACE/hub/deploy/wrangler/node_modules/.bin:$PATH" node "$GITHUB_WORKSPACE/hub/scripts/release-d1.mjs"'
].join('\n');
const smoke = `curl --disable --silent --globoff --proto '=https' --max-time 30 --output /dev/null --write-out '%{http_code}' -- "$SMOKE_URL" | grep -Fxq -- "$EXPECT_STATUS"`;
const migrationEnv = {
  STAGE: '${{ inputs.environment }}',
  BACKUP_BUCKET: '${{ steps.verify.outputs.backup_bucket }}',
  ALLOW_DESTRUCTIVE: '${{ inputs.allow-destructive }}',
  CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}',
  CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}',
  BACKUP_ENCRYPTION_KEY: '${{ secrets.BACKUP_ENCRYPTION_KEY }}'
};
const smokeEnv = {
  SMOKE_URL: '${{ steps.verify.outputs.smoke_url }}',
  EXPECT_STATUS: '${{ steps.verify.outputs.expect_status }}'
};
const shellCommands = new Set([
  verify, install, deploy,
  '[[ "$HOST" == github-hosted ]] || exit 1',
  '[[ "$ARTIFACT" =~ ^build-[0-9]+-[0-9]+$ ]] || exit 1',
  '[[ "$STAGE" == staging || "$STAGE" == production ]] || exit 1',
  'cd "$RUNNER_TEMP/delivery"',
  'ln -s /dev/null tool.log',
  'export HOME="$PWD" WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$PWD/tool.log"',
  'umask 077',
  `printf '%s' "$ANDROID_KEYSTORE_B64" | base64 --decode > keystore 2>/dev/null || exit 1`,
  'unset ANDROID_KEYSTORE_B64',
  'unset ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD',
  "printf 'Worker deployment failed\\n' >&2",
  'java "$GITHUB_WORKSPACE/hub/deploy/Sign.java" >/dev/null 2>&1 || { printf \'AAB signing or verification failed\\n\' >&2; exit 1; }',
  'jarsigner -verify signed.aab >/dev/null 2>&1',
  'rm -f -- "$RUNNER_TEMP/delivery/keystore"',
  'rm -rf -- "$RUNNER_TEMP/delivery"',
  'exit 1', '}'
]);

function checkRun(script, reject) {
  if (/\$\{\{|\$\(|`/.test(script)) reject('dynamic release command');
  for (const line of script.split('\n')) {
    const command = line.trim();
    if (!command || command.startsWith('#') || shellCommands.has(command)) continue;
    if (/^: "\$\{([A-Z0-9_]+):\?Missing \1\}"$/.test(command)) continue;
    if (/\b(?:npm|pnpm)\s+(?:install|ci|i)\b/.test(command))
      reject('require ' + install);
    else if (/\bwrangler\b/.test(command))
      reject('require wrangler deploy --no-bundle with hub config');
    else reject('unapproved release command or caller path');
  }
}

const sha = /^[0-9a-f]{40}$/;
const unsafeEnv = /^(?:(?:BASH_ENV|ENV|NODE_OPTIONS|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS)$|LD_|DYLD_|PYTHON|NPM_CONFIG_)/i;
const incoming = '${{ runner.temp }}/incoming';
function safeUploadPath(path) {
  // Each upload pattern must stay under runner.temp, even in a multiline list.
  return typeof path === 'string' && path.split('\n').every(pattern =>
    /^\$\{\{ runner\.temp \}\}\/[\w.*?/-]+$/.test(pattern) && !pattern.split('/').includes('..'));
}

const mapping = value => typeof value === 'object' && !Array.isArray(value);
const actionRuns = new Map([
  ['actions/checkout/action.yml', ['checkout']],
  ['actions/check-digests/action.yml', ['check-digests']],
  ['actions/prepare-tools/action.yml', ['prepare-tools']],
  ['actions/run-program/action.yml', ['run-program']],
  ['actions/pack/action.yml', ['pack']],
  ['actions/store/action.yml', ['store']],
  ['actions/fetch/action.yml', ['fetch-prepare', ...Array(29).fill('fetch-wait'), 'fetch-finish']]
]);
const artifactPins = new Set([
  'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
  'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333'
]);

function checkComposite(file, root, fields, report) {
  const expected = actionRuns.get(file);
  if (!expected) return report('unknown composite action');
  if (root.runs?.using !== 'composite' || !Array.isArray(root.runs.steps))
    return report('require runs.using: composite and explicit steps');
  if (typeof root.inputs !== 'object' || !mapping(root.inputs)) report('require an inputs mapping');
  const fetch = file === 'actions/fetch/action.yml';
  const fetchCondition = index => {
    if (index === 60) return 'always()';
    if (index >= 3 && index <= 59 && index % 2 === 1)
      return `steps.wait-${(index - 1) / 2}.outputs.look == 'true'`;
    if (index >= 4 && index <= 58 && index % 2 === 0)
      return `steps.wait-${index / 2 - 1}.outputs.look == 'true'`;
  };
  for (const { parent, key, value, raw } of fields) {
    if (key.toLowerCase() === 'secrets') report('composite actions may not use secrets');
    if (key === 'uses' && (!artifactPins.has(value) || !/\s+#\s*v/.test(raw)))
      report('only pinned artifact actions with version comments are allowed');
    if (typeof value === 'string' && /\$\{\{\s*secrets\./i.test(value)) report('composite actions may not use secrets');
    if (typeof value === 'string' && /\$\{\{\s*github\.token\s*\}\}/i.test(value) &&
        (file !== 'actions/checkout/action.yml' || parent !== root.inputs?.token || key !== 'default' || value !== '${{ github.token }}'))
      report('github.token is allowed only as checkout token default');
    if (key === 'run' && (typeof value !== 'string' || !/^node "\$GITHUB_ACTION_PATH\/\.\.\/lib\/[a-z-]+\.mjs"$/.test(value)))
      report('run must use the constant action library command');
    if (key.toLowerCase() === 'if') {
      const index = root.runs.steps.indexOf(parent);
      if (key !== 'if' || !fetch || fetchCondition(index) !== value)
        report('if is allowed only in the exact fetch wait sequence');
    }
  }
  const runs = root.runs.steps.filter(step => 'run' in step);
  if (runs.length !== expected.length) report('unexpected number of run steps');
  if (fetch) {
    const steps = root.runs.steps;
    if (steps.length !== 61) report('fetch requires 30 download looks and 29 wait steps');
    const pin = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333';
    const checkDownload = (step, index) => {
      const condition = fetchCondition(index);
      const expectedKeys = condition ? ['if', 'uses', 'with'] : ['uses', 'with'];
      if (!step || step.uses !== pin || Object.keys(step).sort().join(',') !== expectedKeys.sort().join(','))
        report('fetch download step must use the pinned action and exact condition');
      const values = step?.with;
      if (!mapping(values) || Object.keys(values).sort().join(',') !== 'merge-multiple,path,pattern,skip-decompress' ||
          values.pattern !== '${{ inputs.name }}' || values['merge-multiple'] !== 'true' ||
          values.path !== '${{ steps.prepare.outputs.directory }}' || values['skip-decompress'] !== '${{ inputs.allow-unknown-sha256 }}')
        report('fetch download requires exactly pattern, merge-multiple, path, and skip-decompress');
      if (condition && step?.if !== condition) report('fetch download has the wrong condition');
      if (!condition && step && 'if' in step) report('first fetch download must be unconditional');
    };
    checkDownload(steps[1], 1);
    for (let look = 1; look <= 29; look++) {
      const waitIndex = 2 * look;
      const wait = steps[waitIndex];
      const condition = look === 1 ? undefined : `steps.wait-${look - 1}.outputs.look == 'true'`;
      if (wait?.id !== `wait-${look}` || wait?.run !== 'node "$GITHUB_ACTION_PATH/../lib/fetch-wait.mjs"' ||
          wait?.shell !== 'bash' || (condition ? wait.if !== condition : 'if' in (wait || {})))
        report('fetch wait steps must follow the exact numbered sequence');
      checkDownload(steps[waitIndex + 1], waitIndex + 1);
    }
    const finish = steps[60];
    if (finish?.id !== 'finish' || finish?.run !== 'node "$GITHUB_ACTION_PATH/../lib/fetch-finish.mjs"' ||
        finish?.shell !== 'bash' || finish?.if !== 'always()')
      report('fetch finish must be the final always step');
  }
  let runIndex = 0;
  for (const step of root.runs.steps) {
    if (step.uses) {
      if (!artifactPins.has(step.uses) || Object.keys(step).some(key => !['uses', 'with', ...(fetch ? ['if'] : [])].includes(key)))
        report('only pinned artifact steps with explicit inputs are allowed');
      continue;
    }
    if (step.shell !== 'bash' || step.run !== `node "$GITHUB_ACTION_PATH/../lib/${expected[runIndex]}.mjs"`)
      report('run step must use shell: bash and its constant library command');
    const expectedId = runIndex === 0 ? 'prepare' : runIndex === expected.length - 1 ? 'finish' : `wait-${runIndex}`;
    if (fetch && step.id !== expectedId) report('fetch run step has the wrong id or position');
    if (typeof step.run === 'string' && step.run.includes('${{')) report('expressions are forbidden in run');
    if (!mapping(step.env)) report('run inputs must be passed through step env');
    else for (const [name, value] of Object.entries(step.env)) {
      const expression = typeof value === 'string' && /^\$\{\{\s*(inputs\.[\w-]+|steps\.[\w-]+\.outputs\.[\w-]+)\s*\}\}$/.exec(value);
      if (!/^INPUT_[A-Z0-9_]+$/.test(name) || !expression ||
          (expression[1].startsWith('inputs.') && !Object.hasOwn(root.inputs || {}, expression[1].slice(7))))
        report('run inputs must use INPUT_ env values from declared inputs or step outputs');
    }
    runIndex++;
  }
}
const hubInputs = {
  repository: 'astronlabltd/devops-pkg',
  ref: '${{ env.HUB_REF }}',
  path: 'hub',
  'persist-credentials': 'false'
};

function checkReleaseJob(job, root, reject) {
  if (job['runs-on'] !== 'ubuntu-24.04') reject('release requires ubuntu-24.04');
  if (!Array.isArray(job.steps)) return reject('release requires explicit steps');
  let downloaded = false, checkedOut = false, installed = false;
  let verified = false, migrated = false, deployed = false, smoked = false;
  const worker = "steps.verify.outputs.target == 'cloudflare-worker'";
  for (const [index, step] of job.steps.entries()) {
    const rejectStep = reason => reject('step ' + (index + 1) + ': ' + reason);
    if (step.uses?.startsWith('actions/download-artifact@')) {
      if (step.with?.path !== incoming) rejectStep('require artifact download path ' + incoming);
      if (checkedOut) rejectStep('require artifact download before hub checkout');
      downloaded = true;
    }
    if (step.uses?.startsWith('actions/upload-artifact@') && !safeUploadPath(step.with?.path))
      rejectStep('require artifact upload path under ${{ runner.temp }}');
    if (step.uses?.startsWith('actions/checkout@')) {
      if (checkedOut || !mapping(step.with) ||
          Object.keys(step).some(k => !['name', 'uses', 'with'].includes(k)) ||
          Object.keys(step.with).length !== Object.keys(hubInputs).length ||
          Object.entries(hubInputs).some(([k, v]) => step.with[k] !== v) ||
          !sha.test(root.env?.HUB_REF))
        rejectStep('no checkout except the pinned hub at HUB_REF');
      checkedOut = true;
    }
    if (!('run' in step)) {
      if (!step.uses || 'shell' in step) rejectStep('expected a release action or bash step');
      continue;
    }
    if ('uses' in step || step.shell !== 'bash') rejectStep('release run requires explicit shell: bash');
    if (typeof step.run !== 'string') {
      rejectStep('release requires a literal script');
      continue;
    }
    if (step.run === migrate || step.run === smoke) {
      const isD1 = step.run === migrate;
      const env = isD1 ? migrationEnv : smokeEnv;
      const condition = isD1 ? "steps.verify.outputs.backup_bucket != ''" : "steps.verify.outputs.smoke_url != ''";
      if (step.if !== condition || Object.keys(step).some(k => !['name', 'shell', 'if', 'run', 'env'].includes(k)) ||
          !mapping(step.env) || Object.keys(step.env).length !== Object.keys(env).length ||
          Object.entries(env).some(([key, value]) => step.env[key] !== value))
        rejectStep('require exact D1 or smoke condition and environment');
      if (isD1) {
        if (!verified || !installed || migrated || deployed) rejectStep('require npm ci and verification before D1');
        migrated = true;
      } else {
        if (!deployed || smoked) rejectStep('require one smoke check after Worker deploy');
        smoked = true;
      }
    } else checkRun(step.run, rejectStep);
    if (step.run.includes('$GITHUB_WORKSPACE/hub/') && !checkedOut)
      rejectStep('require pinned hub checkout before using hub files');
    if (step.run === verify) {
      if (verified || step.id !== 'verify' || step.env?.STAGE !== migrationEnv.STAGE ||
          Object.keys(step).some(k => !['name', 'id', 'env', 'shell', 'run'].includes(k)))
        rejectStep('require unconditional verification of the selected stage before release');
      verified = true;
    }
    if (step.run === install && step.if === worker) installed = true;
    if (step.run.includes(deploy)) {
      if (!installed) rejectStep('require ' + install + ' before deploy');
      if (!migrated || deployed || step.if !== worker || step.env?.STAGE !== migrationEnv.STAGE)
        rejectStep('require D1 before Worker deploy with matching stage and hub config');
      deployed = true;
    }
  }
  if ((migrated || deployed) && !smoked) reject('require smoke check after Worker deploy');
  if (downloaded && !checkedOut) reject('require pinned hub checkout after artifact download');
}

// An OIDC job is a fixed shape: it holds no secrets and runs only the reviewed
// hub script. Only the two below may request id-token (R-9b and Play upload).
const agentSecretCanonical = `name: AgentSecret checks
on:
  workflow_call:
    inputs:
      checks:
        type: string
        required: true
permissions:
  contents: read
env:
  HUB_REF: 'HUB'
jobs:
  checks:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'push' &&
       (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) ||
        startsWith(github.ref, 'refs/tags/')))
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Require a GitHub-hosted runner
        shell: bash
        env:
          HOST: \${{ runner.environment }}
        run: |
          [[ "$HOST" == github-hosted ]] || exit 1
      - uses: actions/checkout@PIN # v0
        with:
          repository: astronlabltd/devops-pkg
          ref: \${{ env.HUB_REF }}
          path: hub
          persist-credentials: false
      - uses: actions/setup-node@PIN # v0
        with:
          node-version: '24'
      - name: Run AgentSecret status checks
        shell: bash
        env:
          CHECKS: \${{ inputs.checks }}
          GH_TOKEN: \${{ github.token }}
        run: node "$GITHUB_WORKSPACE/hub/deploy/agentsecret.mjs"
      - name: Remove AgentSecret files
        if: always() && runner.environment == 'github-hosted'
        shell: bash
        run: rm -rf -- "$RUNNER_TEMP/agentsecret"
`;

// The Play job is fixed the same way: it takes a signed bundle, holds no
// secrets, and uses its OIDC token only in the reviewed upload script.
const playCanonical = `name: Publish to Google Play
on:
  workflow_call:
    inputs:
      artifact-name:
        type: string
        required: true
      package-name:
        type: string
        required: true
      gcp-workload-identity-provider:
        type: string
        required: true
      gcp-service-account:
        type: string
        required: true
      track:
        type: string
        required: false
        default: internal
      status:
        type: string
        required: false
        default: draft
      release-notes:
        type: string
        required: false
        default: ''
      send-for-review:
        type: boolean
        required: false
        default: false

permissions:
  contents: read

env:
  HUB_REF: 'HUB'

concurrency:
  group: play-\${{ github.repository }}-\${{ inputs.package-name }}
  cancel-in-progress: false

jobs:
  publish:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'push' &&
       (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) ||
        startsWith(github.ref, 'refs/tags/')))
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      id-token: write
    steps:
      - name: Require a GitHub-hosted runner
        shell: bash
        env:
          HOST: \${{ runner.environment }}
        run: |
          [[ "$HOST" == github-hosted ]] || exit 1
      - name: Check inputs
        env:
          ARTIFACT: \${{ inputs.artifact-name }}
        shell: bash
        run: |
          [[ "$ARTIFACT" =~ ^build-[0-9]+-[0-9]+$ ]] || exit 1
      - uses: actions/download-artifact@PIN # v0
        with:
          name: signed-\${{ inputs.artifact-name }}
          path: \${{ runner.temp }}/incoming
      - uses: actions/checkout@PIN # v0
        with:
          repository: astronlabltd/devops-pkg
          ref: \${{ env.HUB_REF }}
          path: hub
          persist-credentials: false
      - uses: actions/setup-node@PIN # v0
        with:
          node-version: '24'
      - name: Upload to Google Play
        shell: bash
        env:
          AAB: \${{ runner.temp }}/incoming/signed.aab
          PACKAGE: \${{ inputs.package-name }}
          TRACK: \${{ inputs.track }}
          STATUS: \${{ inputs.status }}
          NOTES: \${{ inputs.release-notes }}
          REVIEW: \${{ inputs.send-for-review && 'send' || 'hold' }}
          PROVIDER: \${{ inputs.gcp-workload-identity-provider }}
          SERVICE_ACCOUNT: \${{ inputs.gcp-service-account }}
        run: node "$GITHUB_WORKSPACE/hub/deploy/play.mjs"
`;

function checkOidcJob(label, canonical, root, report) {
  if (!sha.test(root.env?.HUB_REF)) report('HUB_REF must be a single top-level 40-character SHA');
  const normal = JSON.parse(JSON.stringify(root), (key, value) =>
    key === 'HUB_REF' && sha.test(value) ? 'HUB'
      : key === 'uses' && typeof value === 'string' ? value.replace(/@[0-9a-f]{40}$/, '@PIN') : value);
  if (JSON.stringify(normal) !== JSON.stringify(parseWorkflow(canonical).root))
    report(label + ' workflow must match the reviewed OIDC job exactly');
}

export function lintFile(file, text) {
  const errors = [];
  const build = /^build\.ya?ml$/.test(basename(file));
  const release = /^release\.ya?ml$/.test(basename(file));
  const agentsecret = /^agentsecret\.ya?ml$/.test(basename(file));
  const play = /^play\.ya?ml$/.test(basename(file));
  const composite = /^actions\/[^/]+\/action\.yml$/.test(file);
  const report = reason => errors.push(file + ': ' + reason);
  if (build && /\bsecrets\b/i.test(text)) report('build may not access secrets');
  if (agentsecret && /\bsecrets\b/i.test(text)) report('AgentSecret OIDC job may not access secrets');
  if (play && /\bsecrets\b/i.test(text)) report('Play OIDC job may not access secrets');
  try {
    const { root, fields } = parseWorkflow(text);
    if (composite) {
      checkComposite(file, root, fields, report);
      return errors;
    }
    if (build && (root.permissions?.contents !== 'read' || Object.keys(root.permissions).length !== 1))
      report('only contents: read allowed in build top-level permissions');
    const steps = new Set(Object.values(root.jobs).flatMap(job => job.steps ?? []));
    const d1Env = [...steps].find(step => step.run === migrate)?.env;
    const credentialSteps = new Map([...steps].filter(step => step.env).map(step => [step.env, step.run]));
    if (release && root.on?.workflow_call) {
      const call = root.on.workflow_call;
      const gate = call.inputs?.['allow-destructive'];
      if (gate?.type !== 'boolean' || gate.default !== 'false' || gate.required !== 'false' ||
          call.secrets?.BACKUP_ENCRYPTION_KEY?.required !== 'false')
        report('require default-off allow-destructive and optional backup key');
    }
    for (const { parent, key, value, raw, number } of fields) {
      const reject = reason => errors.push(file + ':' + number + ': ' + reason);
      const lower = key.toLowerCase();
      if (build && lower === 'permissions' && parent !== root)
        reject('no job-level permissions in build');
      if (build && lower === 'id-token') reject('only contents: read allowed in build');
      if (lower === 'uses') {
        if (key !== 'uses' || typeof value !== 'string') throw Error('Expected literal uses');
        const [path, ref, ...rest] = value.split('@');
        const action = path.split('/').slice(0, 2).join('/');
        if (release && !['actions/upload-artifact', 'actions/download-artifact', 'actions/setup-node', 'actions/checkout'].includes(path))
          reject('no checkout or other unapproved release actions');
        const selfTestLocal = file === '.github/workflows/self-test.yml' && /^\.\/actions\/[a-z-]+$/.test(path);
        if (!selfTestLocal && !/^\.\/\.github\/workflows\/(?:build|release)\.yml$/.test(path)) {
          if (!approved.has(action)) reject('action is not allowlisted');
          if (rest.length || !sha.test(ref) || !/\s+#\s*v\d/.test(raw))
            reject('pin action by SHA with version comment');
        }
      }
      if (!release) continue;
      if (typeof value === 'string' && /\bsecrets\b/i.test(value)) {
        const run = credentialSteps.get(parent);
        const cloudflare = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'].includes(key);
        const android = ['ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'].includes(key);
        if (value !== '${{ secrets.' + key + ' }}' ||
            !(parent === d1Env || (cloudflare && run?.includes(deploy)) || (android && run?.includes('hub/deploy/Sign.java'))))
          reject('secrets restricted to named credential step env');
      }
      if (lower === 'id-token' || (lower === 'permissions' && !mapping(value)))
        reject('use explicit permissions with id-token disabled until AgentSecret R-9');
      if (['container', 'services', 'working-directory', 'defaults'].includes(lower))
        reject('unsupported release execution context: ' + key);
      if (['shell', 'run', 'uses'].includes(lower) && (key !== lower || !steps.has(parent)))
        reject('require canonical release step keys');
      if (lower === 'env') {
        if (!mapping(value)) reject('require explicit release env mapping');
        else for (const name of Object.keys(value)) {
          if (value !== d1Env && /^(BACKUP_ENCRYPTION_KEY|ALLOW_DESTRUCTIVE|BACKUP_BUCKET)$/i.test(name))
            reject('D1 variables restricted to D1 step env');
          if (unsafeEnv.test(name) || /^PATH$/i.test(name))
            reject('unsafe release env key ' + name);
          if (name.toUpperCase() === 'HUB_REF' &&
              (value !== root.env || name !== 'HUB_REF' || !sha.test(value[name])))
            reject('HUB_REF must be a single top-level 40-character SHA');
        }
      }
    }
    if (agentsecret) checkOidcJob('AgentSecret', agentSecretCanonical, root, report);
    if (play) checkOidcJob('Play', playCanonical, root, report);
    if (release) for (const [id, job] of Object.entries(root.jobs))
      checkReleaseJob(job, root, reason => report(id + ': ' + reason));
  } catch (error) { report(error.message); }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = process.argv.length > 2 ? process.argv.slice(2) : [...workflows('.github'), ...actionManifests()];
  const errors = files.flatMap(file => lintFile(file, readFileSync(file, 'utf8')));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log('Hub policy and action pins passed.');
}
