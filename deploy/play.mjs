#!/usr/bin/env node
// Upload a signed Android App Bundle to one Google Play track. Sign-in is keyless:
// GitHub's OIDC assertion is exchanged for a short-lived Google token, so there is
// no service-account key to store. The default release status is draft.
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = 'https://androidpublisher.googleapis.com';
const STS = 'https://sts.googleapis.com/v1/token';
const IAM = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/';
const TRACKS = ['internal', 'alpha', 'beta', 'production'];
const STATUSES = ['draft', 'completed'];
const REVIEWS = ['hold', 'send'];

export function parseInputs(env) {
  const need = (name, pattern, value = env[name] ?? '') => {
    if (!pattern.test(value)) throw Error('Invalid ' + name);
    return value;
  };
  const inputs = {
    aab: need('AAB', /\.aab$/),
    packageName: need('PACKAGE', /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/),
    track: need('TRACK', new RegExp('^(' + TRACKS.join('|') + ')$')),
    status: need('STATUS', new RegExp('^(' + STATUSES.join('|') + ')$')),
    review: need('REVIEW', new RegExp('^(' + REVIEWS.join('|') + ')$'), env.REVIEW || 'hold'),
    provider: need('PROVIDER',
      /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/),
    serviceAccount: need('SERVICE_ACCOUNT', /^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/),
    notes: env.NOTES ?? ''
  };
  if (inputs.notes.length > 500) throw Error('NOTES is longer than 500 characters');
  return inputs;
}

// A bundle stores its manifest as protobuf. The root `package` attribute is
// field 2 (name) followed by field 3 (value).
export function manifestPackage(manifest) {
  const mark = Buffer.from('\x12\x07package\x1a', 'latin1');
  let at = manifest.indexOf(mark);
  if (at < 0) return '';
  at += mark.length;
  let length = 0;
  for (let shift = 0; shift <= 14; shift += 7) {
    const byte = manifest[at++];
    length |= (byte & 0x7f) << shift;
    if (byte < 0x80) return manifest.toString('utf8', at, at + length);
  }
  return '';
}

export function bundlePackage(file) {
  const result = spawnSync('unzip', ['-p', file, 'base/manifest/AndroidManifest.xml'], { maxBuffer: 4 << 20 });
  if (result.status !== 0) throw Error('Not an Android App Bundle: ' + file);
  return manifestPackage(result.stdout);
}

async function call(fetchImpl, step, url, { token, body, type = 'application/json', method = 'POST', timeout = 60_000 } = {}) {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = type;
  const response = await fetchImpl(url, {
    method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeout)
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text || '{}'); } catch {}
  if (!response.ok) {
    const reason = String(data.error?.message ?? data.error_description ?? data.error ?? 'no detail')
      .replace(/\s+/g, ' ').slice(0, 600);
    throw Error(step + ' failed with HTTP ' + response.status + ': ' + reason);
  }
  return data;
}

export async function accessToken({ provider, serviceAccount }, env, fetchImpl = fetch) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw Error('Grant id-token: write to the calling job');
  const request = new URL(url);
  request.searchParams.set('audience', 'https://iam.googleapis.com/' + provider);
  const assertion = (await call(fetchImpl, 'GitHub sign-in', request.href, { token: bearer, method: 'GET' })).value;
  const federated = await call(fetchImpl, 'Google token exchange', STS, {
    body: JSON.stringify({
      audience: '//iam.googleapis.com/' + provider,
      grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
      requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
      scope: 'https://www.googleapis.com/auth/cloud-platform',
      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
      subjectToken: assertion
    })
  });
  const account = await call(fetchImpl, 'Service account sign-in', IAM + serviceAccount + ':generateAccessToken', {
    token: federated.access_token,
    body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/androidpublisher'], lifetime: '900s' })
  });
  return account.accessToken;
}

export async function publish(inputs, token, fetchImpl = fetch) {
  const { aab, packageName, track, status, review, notes } = inputs;
  const app = '/androidpublisher/v3/applications/' + packageName + '/edits';
  const edit = (await call(fetchImpl, 'Opening an edit', API + app, { token, body: '{}' })).id;
  if (!/^[A-Za-z0-9_-]+$/.test(edit ?? '')) throw Error('Opening an edit returned no id');
  const bundle = await call(fetchImpl, 'Bundle upload', API + '/upload' + app + '/' + edit + '/bundles?uploadType=media', {
    token, body: readFileSync(aab), type: 'application/octet-stream', timeout: 600_000
  });
  if (!Number.isInteger(bundle.versionCode)) throw Error('Bundle upload returned no version code');
  const release = { versionCodes: [String(bundle.versionCode)], status };
  if (notes) release.releaseNotes = [{ language: 'en-US', text: notes }];
  await call(fetchImpl, 'Track update', API + app + '/' + edit + '/tracks/' + track, {
    token, method: 'PUT', body: JSON.stringify({ track, releases: [release] })
  });
  // Never cancel a review in progress. Unless asked to send, also keep this edit and any other
  // unsent Play Console changes out of review; Google refuses the commit when it cannot hold them.
  const query = '?changesInReviewBehavior=ERROR_IF_IN_REVIEW' +
    (review === 'send' ? '' : '&changesNotSentForReview=true');
  await call(fetchImpl, 'Commit', API + app + '/' + edit + ':commit' + query, { token });
  return bundle.versionCode;
}

export async function main(env = process.env, fetchImpl = fetch) {
  const inputs = parseInputs(env);
  const found = bundlePackage(inputs.aab);
  if (found !== inputs.packageName)
    throw Error('The bundle is for "' + found + '", not ' + inputs.packageName);
  const versionCode = await publish(inputs, await accessToken(inputs, env, fetchImpl), fetchImpl);
  const line = inputs.packageName + ' version ' + versionCode + ' is on the ' + inputs.track +
    ' track (' + inputs.status + ')';
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, '### Google Play\n\n' + line + '\n');
  return versionCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
