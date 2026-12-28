import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, manifestPackage, parseInputs } from '../deploy/play.mjs';

const provider = 'projects/12345/locations/global/workloadIdentityPools/github/providers/devops-pkg';
const account = 'play-release@example-project.iam.gserviceaccount.com';
const manifest = name => Buffer.concat([
  Buffer.from('\x0a\x03abc\x12\x07package\x1a', 'latin1'), Buffer.from([name.length]), Buffer.from(name + '\x22\x00')
]);

// A minimal bundle: only the manifest entry the script reads.
function bundle(t, name = 'com.example.app') {
  const dir = mkdtempSync(join(tmpdir(), 'play-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'base/manifest'), { recursive: true });
  writeFileSync(join(dir, 'base/manifest/AndroidManifest.xml'), manifest(name));
  const zip = spawnSync('python3', ['-I', '-m', 'zipfile', '-c', 'signed.aab', 'base'], { cwd: dir });
  assert.equal(zip.status, 0, String(zip.stderr));
  return { dir, aab: join(dir, 'signed.aab') };
}

const env = (aab, extra = {}) => ({
  AAB: aab, PACKAGE: 'com.example.app', TRACK: 'internal', STATUS: 'draft', NOTES: '',
  PROVIDER: provider, SERVICE_ACCOUNT: account,
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.example/token?v=1',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-bearer', ...extra
});

function google(fail) {
  const calls = [];
  const replies = [
    { value: 'assertion' }, { access_token: 'federated' }, { accessToken: 'play-token' },
    { id: 'edit1' }, { versionCode: 7 }, {}, {}
  ];
  const fetchImpl = async (url, options) => {
    calls.push({ url, ...options });
    if (calls.length === fail) return new Response('{"error":{"message":"not\\nallowed"}}', { status: 403 });
    return new Response(JSON.stringify(replies[calls.length - 1]));
  };
  return { calls, fetchImpl };
}

test('publishes a draft through one edit with a keyless token', async t => {
  const { dir, aab } = bundle(t);
  const { calls, fetchImpl } = google();
  const summary = join(dir, 'summary.md');
  assert.equal(await main(env(aab, { GITHUB_STEP_SUMMARY: summary, NOTES: 'First build' }), fetchImpl), 7);
  const base = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.app/edits';
  assert.deepEqual(calls.map(c => c.method + ' ' + c.url), [
    'GET https://pipelines.example/token?v=1&audience=' + encodeURIComponent('https://iam.googleapis.com/' + provider),
    'POST https://sts.googleapis.com/v1/token',
    'POST https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + account + ':generateAccessToken',
    'POST ' + base,
    'POST ' + base.replace('.com/', '.com/upload/') + '/edit1/bundles?uploadType=media',
    'PUT ' + base + '/edit1/tracks/internal',
    'POST ' + base + '/edit1:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW&changesNotSentForReview=true'
  ]);
  assert.deepEqual(calls.map(c => c.headers.authorization), [
    'Bearer request-bearer', undefined, 'Bearer federated',
    'Bearer play-token', 'Bearer play-token', 'Bearer play-token', 'Bearer play-token'
  ]);
  assert.equal(JSON.parse(calls[1].body).subjectToken, 'assertion');
  assert.deepEqual(calls[4].body, readFileSync(aab));
  assert.deepEqual(JSON.parse(calls[5].body), { track: 'internal', releases: [
    { versionCodes: ['7'], status: 'draft', releaseNotes: [{ language: 'en-US', text: 'First build' }] }
  ] });
  assert.match(readFileSync(summary, 'utf8'), /version 7 is on the internal track \(draft\)/);
});

test('changes go to review only when the caller asks, and never cancel a review', async t => {
  const { aab } = bundle(t);
  const { calls, fetchImpl } = google();
  await main(env(aab, { REVIEW: 'send' }), fetchImpl);
  assert.match(calls.at(-1).url, /:commit\?changesInReviewBehavior=ERROR_IF_IN_REVIEW$/);
});

test('a refused call stops the release and names the step', async t => {
  const { aab } = bundle(t);
  for (const [fail, step] of [[2, 'Google token exchange'], [5, 'Bundle upload'], [7, 'Commit']]) {
    const { calls, fetchImpl } = google(fail);
    await assert.rejects(main(env(aab), fetchImpl), new RegExp(step + ' failed with HTTP 403: not allowed'));
    assert.equal(calls.length, fail);
  }
});

test('nothing is sent for the wrong bundle, bad inputs or a missing OIDC grant', async t => {
  const { aab } = bundle(t, 'com.example.other');
  const { calls, fetchImpl } = google();
  await assert.rejects(main(env(aab), fetchImpl), /bundle is for "com.example.other"/);
  const good = bundle(t).aab;
  await assert.rejects(main(env(good, { ACTIONS_ID_TOKEN_REQUEST_URL: '' }), fetchImpl), /id-token: write/);
  for (const [key, value] of [
    ['PACKAGE', 'com.example.app/../x'], ['PACKAGE', 'single'], ['TRACK', 'public'], ['STATUS', 'inProgress'], ['REVIEW', 'maybe'],
    ['PROVIDER', '//iam.googleapis.com/' + provider], ['SERVICE_ACCOUNT', 'someone@gmail.com'],
    ['NOTES', 'x'.repeat(501)], ['AAB', 'signed.apk']
  ]) assert.throws(() => parseInputs(env(good, { [key]: value })), new RegExp(key), key);
  assert.equal(calls.length, 0);
});

test('reads the package from a bundle manifest of any length', () => {
  assert.equal(manifestPackage(manifest('com.example.app')), 'com.example.app');
  assert.equal(manifestPackage(Buffer.from('<manifest package="com.example.app">')), '');
});
