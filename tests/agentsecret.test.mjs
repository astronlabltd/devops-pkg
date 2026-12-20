import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attest, download, loadPin, main, parseChecks, runChecks } from '../deploy/agentsecret.mjs';

const pin = loadPin();
const temp = () => mkdtempSync(join(tmpdir(), 'asec-'));
const response = (bytes, init = {}) => new Response(bytes, { status: 200, ...init });

test('pin names the attested v3.0.5 release and the hosted broker', () => {
  assert.equal(pin.version, 'v3.0.5');
  assert.equal(pin.sha256, '29374a1996a3d0ff9a6f6e3df1fb3719f8bbb1337d3b9de34a2af1f975a87f67');
  const dir = temp();
  for (const change of [{ repository: 'other/agentsecret' }, { server: 'https://evil.example' },
    { sha256: 'abc' }, { version: 'latest' }, { extra: true }]) {
    writeFileSync(join(dir, 'pin.json'), JSON.stringify({ ...pin, ...change }));
    assert.throws(() => loadPin(join(dir, 'pin.json')), /Invalid AgentSecret pin/);
  }
});

test('checks accept only bounded public HTTPS GET or HEAD calls', () => {
  assert.deepEqual(parseChecks('[{"alias":"cf_api","url":"https://api.cloudflare.com/client/v4/user/tokens/verify"}]'),
    [{ alias: 'CF_API', method: 'GET', url: 'https://api.cloudflare.com/client/v4/user/tokens/verify' }]);
  assert.equal(parseChecks('[{"alias":"A","url":"https://a.example/x","method":"HEAD"}]')[0].method, 'HEAD');
  for (const bad of [
    '', '{}', '[]', JSON.stringify(Array(9).fill({ alias: 'A', url: 'https://a.example' })),
    '[{"alias":"A","url":"http://a.example"}]', '[{"alias":"A","url":"https://u:p@a.example"}]',
    '[{"alias":"A","url":"https://a.example:8443/"}]', '[{"alias":"A","url":"https://a.example/#x"}]',
    '[{"alias":"A","url":"https://127.0.0.1/"}]', '[{"alias":"A","url":"https://[::1]/"}]',
    '[{"alias":"A","url":"https://localhost/"}]', '[{"alias":"A","url":"https://intranet/"}]',
    '[{"alias":"A","url":"https://a.example","method":"POST"}]', '[{"alias":"1A","url":"https://a.example"}]',
    '[{"alias":"A","url":"https://a.example","data":"{}"}]',
    '[{"alias":"A","url":"https://a.example/"},{"alias":"a","url":"https://a.example/"}]'
  ]) assert.throws(() => parseChecks(bad), Error, bad);
});

test('download requires the pinned digest and a bounded size', async () => {
  const bytes = Buffer.from('console.log(1)\n');
  const fake = { ...pin, sha256: createHash('sha256').update(bytes).digest('hex') };
  let seen;
  assert.deepEqual(await download(fake, async url => { seen = url; return response(bytes); }), bytes);
  assert.equal(seen, 'https://github.com/omar391/agentsecret/releases/download/v3.0.5/cli.mjs');
  await assert.rejects(download(pin, async () => response(bytes)), /digest mismatch/);
  await assert.rejects(download(fake, async () => response(bytes, { status: 404 })), /download failed/);
  await assert.rejects(download(fake, async () => response(bytes, { headers: { 'content-length': String(64 << 20) } })), /download failed/);
});

function fakeGh(dir, exit) {
  const bin = join(dir, 'bin');
  writeFileSync(join(dir, 'gh.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'gh.json'))}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
process.exit(${exit});\n`);
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'gh.mjs')}" "$@"\n`);
  chmodSync(join(dir, 'gh'), 0o755);
  return dir + ':' + process.env.PATH;
}

test('attestation pins repository, signer workflow, tag and hosted runners', () => {
  const dir = temp();
  const env = { PATH: fakeGh(dir, 0), GH_TOKEN: 'gh-token', CLOUDFLARE_API_TOKEN: 'leak' };
  attest('/tmp/cli.mjs', pin, env, dir);
  const call = JSON.parse(readFileSync(join(dir, 'gh.json'), 'utf8'));
  assert.deepEqual(call.args, ['attestation', 'verify', '/tmp/cli.mjs', '--repo', 'omar391/agentsecret',
    '--signer-workflow', 'omar391/agentsecret/.github/workflows/cli-release.yml',
    '--source-ref', 'refs/tags/v3.0.5', '--deny-self-hosted-runners']);
  assert.equal(call.env.GH_TOKEN, 'gh-token');
  assert.equal(call.env.CLOUDFLARE_API_TOKEN, undefined);
  const failing = temp();
  assert.throws(() => attest('/tmp/cli.mjs', pin, { PATH: fakeGh(failing, 1) }, failing), /attestation check failed/);
});

function fakeCli(dir) {
  const file = join(dir, 'cli.mjs');
  writeFileSync(file, `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, env: process.env }) + '\\n');
const alias = args[args.indexOf('--alias') + 1];
const replies = { GOOD: [{ status: 200, ok: true }, 0], DENIED: [{ status: null, ok: false }, 1],
  LIAR: [{ status: 500, ok: true }, 0], EXTRA: [{ status: 200, ok: true, body: 'x' }, 0] };
const [out, code] = replies[alias];
console.log(JSON.stringify(out));
process.exitCode = code;\n`);
  return file;
}

test('checks pass only OIDC variables to the CLI and accept only typed 2xx', () => {
  const dir = temp();
  const cli = fakeCli(dir);
  const env = { PATH: process.env.PATH, GH_TOKEN: 'gh-token', CLOUDFLARE_API_TOKEN: 'secret', NODE_OPTIONS: '--x',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://run.actions.githubusercontent.com/token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'bearer' };
  const checks = parseChecks(JSON.stringify(['GOOD', 'DENIED', 'LIAR', 'EXTRA'].map(alias => ({ alias, url: 'https://api.example.com/v1?a=1' }))));
  const results = runChecks(cli, checks, pin, env, dir);
  assert.deepEqual(results.map(r => [r.alias, r.status, r.ok]),
    [['GOOD', 200, true], ['DENIED', null, false], ['LIAR', 500, false], ['EXTRA', null, false]]);
  assert.ok(results.every(r => r.host === 'api.example.com' && !('url' in r)));
  const calls = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls[0].args, ['request', '--workload', '--alias', 'GOOD', '--url', 'https://api.example.com/v1?a=1', '--method', 'GET']);
  for (const { env: child } of calls) {
    assert.equal(child.AGENTSECRET_SERVER, 'https://agentsecret.astronlab.com');
    assert.equal(child.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'bearer');
    for (const key of ['GH_TOKEN', 'CLOUDFLARE_API_TOKEN', 'NODE_OPTIONS']) assert.equal(child[key], undefined, key);
  }
  assert.throws(() => runChecks(cli, checks, pin, { PATH: process.env.PATH }, dir), /id-token: write/);
});

test('main validates checks before download and always removes its directory', async () => {
  const runner = temp();
  let fetched = false;
  const fetchImpl = async () => { fetched = true; return response(Buffer.from('tampered')); };
  await assert.rejects(main([], { RUNNER_TEMP: runner, CHECKS: '[]', PATH: process.env.PATH }, fetchImpl), /1 to 8/);
  assert.equal(fetched, false);
  await assert.rejects(main([], { RUNNER_TEMP: runner, CHECKS: '[{"alias":"A","url":"https://a.example"}]', PATH: process.env.PATH }, fetchImpl), /digest mismatch/);
  assert.equal(fetched, true);
  assert.equal(existsSync(join(runner, 'agentsecret')), false);
  await assert.rejects(main(['--other'], { RUNNER_TEMP: runner }, fetchImpl), /Usage/);
});
