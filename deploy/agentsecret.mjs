#!/usr/bin/env node
// Install the pinned AgentSecret CLI and run brokered workload status checks.
// The runner never receives a secret value: each check exchanges a fresh
// GitHub OIDC assertion for a proxy-only session and prints only status/ok.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isIP } from 'node:net';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_CHECKS = 8;
const METHODS = new Set(['GET', 'HEAD']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function loadPin(file = join(dirname(fileURLToPath(import.meta.url)), 'agentsecret.json')) {
  const pin = JSON.parse(readFileSync(file, 'utf8'));
  const keys = ['version', 'repository', 'sha256', 'signerWorkflow', 'server'];
  if (!pin || typeof pin !== 'object' || Array.isArray(pin) ||
      Object.keys(pin).sort().join() !== [...keys].sort().join() ||
      !/^v\d+\.\d+\.\d+$/.test(pin.version) ||
      pin.repository !== 'omar391/agentsecret' ||
      !/^[0-9a-f]{64}$/.test(pin.sha256) ||
      pin.signerWorkflow !== pin.repository + '/.github/workflows/cli-release.yml' ||
      pin.server !== 'https://agentsecret.astronlab.com')
    throw Error('Invalid AgentSecret pin');
  return pin;
}

export function parseChecks(text) {
  let checks;
  try { checks = JSON.parse(text); } catch { throw Error('checks must be a JSON array'); }
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > MAX_CHECKS)
    throw Error('checks must list 1 to ' + MAX_CHECKS + ' entries');
  const seen = new Set();
  return checks.map((check, index) => {
    const bad = reason => Error('check ' + (index + 1) + ': ' + reason);
    if (!check || typeof check !== 'object' || Array.isArray(check)) throw bad('expected an object');
    if (Object.keys(check).some(key => !['alias', 'url', 'method'].includes(key))) throw bad('unknown field');
    const { alias, url } = check;
    if (typeof alias !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(alias)) throw bad('invalid alias');
    const method = check.method ?? 'GET';
    if (!METHODS.has(method)) throw bad('method must be GET or HEAD');
    if (typeof url !== 'string' || url.length > 2048) throw bad('invalid url');
    let parsed;
    try { parsed = new URL(url); } catch { throw bad('invalid url'); }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port ||
        parsed.hash || url.includes('#') || isIP(host) || !host.includes('.') ||
        /(^|\.)localhost$/i.test(host))
      throw bad('url must be public HTTPS without credentials, port or fragment');
    const entry = { alias: alias.toUpperCase(), method, url: parsed.href };
    const key = JSON.stringify(entry);
    if (seen.has(key)) throw bad('duplicate check');
    seen.add(key);
    return entry;
  });
}

export async function download(pin, fetchImpl = fetch) {
  const url = 'https://github.com/' + pin.repository + '/releases/download/' + pin.version + '/cli.mjs';
  const response = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
  if (!response.ok || Number(response.headers.get('content-length') || 0) > MAX_BYTES)
    throw Error('AgentSecret CLI download failed');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_BYTES) throw Error('AgentSecret CLI download failed');
  if (sha256(bytes) !== pin.sha256) throw Error('AgentSecret CLI digest mismatch');
  return bytes;
}

// Defense in depth beside the digest pin: the asset must also carry a build
// provenance attestation from the tagged release workflow on a hosted runner.
export function attest(file, pin, env, home) {
  const result = spawnSync('gh', [
    'attestation', 'verify', file,
    '--repo', pin.repository,
    '--signer-workflow', pin.signerWorkflow,
    '--source-ref', 'refs/tags/' + pin.version,
    '--deny-self-hosted-runners'
  ], {
    env: { PATH: env.PATH, HOME: home, GH_TOKEN: env.GH_TOKEN, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    stdio: 'ignore',
    timeout: 120_000
  });
  if (result.status !== 0) throw Error('AgentSecret CLI attestation check failed');
}

export function runChecks(cli, checks, pin, env, home) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)
    throw Error('Grant id-token: write to the calling job');
  // Pass only what the CLI needs. No GitHub token or caller variables.
  const childEnv = {
    PATH: env.PATH,
    HOME: home,
    AGENTSECRET_SERVER: pin.server,
    ACTIONS_ID_TOKEN_REQUEST_URL: env.ACTIONS_ID_TOKEN_REQUEST_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  };
  return checks.map(check => {
    const result = spawnSync(process.execPath, [
      cli, 'request', '--workload', '--alias', check.alias, '--url', check.url, '--method', check.method
    ], { env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 90_000, maxBuffer: 4096 });
    let status = null, ok = false;
    try {
      const output = JSON.parse(result.stdout.trim());
      if (Object.keys(output).sort().join() === 'ok,status' &&
          (output.status === null || Number.isInteger(output.status))) {
        status = output.status;
        ok = output.ok === true && result.status === 0 && status >= 200 && status < 300;
      }
    } catch {}
    return { alias: check.alias, method: check.method, host: new URL(check.url).host, status, ok };
  });
}

export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch) {
  const verifyOnly = argv.length === 1 && argv[0] === '--verify-only';
  if (argv.length && !verifyOnly) throw Error('Usage: agentsecret.mjs [--verify-only]');
  if (!env.RUNNER_TEMP) throw Error('RUNNER_TEMP is required');
  const pin = loadPin();
  const checks = verifyOnly ? [] : parseChecks(env.CHECKS ?? '');
  const dir = join(resolve(env.RUNNER_TEMP), 'agentsecret');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'home'), { recursive: true, mode: 0o700 });
  try {
    const cli = join(dir, 'cli.mjs');
    writeFileSync(cli, await download(pin, fetchImpl), { mode: 0o500 });
    attest(cli, pin, env, join(dir, 'home'));
    if (verifyOnly) {
      const help = spawnSync(process.execPath, [cli, '--help'], {
        env: { PATH: env.PATH, HOME: join(dir, 'home') }, stdio: 'ignore', timeout: 30_000
      });
      if (help.status !== 0) throw Error('AgentSecret CLI failed to start');
      console.log('AgentSecret CLI ' + pin.version + ' digest and attestation verified.');
      return [];
    }
    const results = runChecks(cli, checks, pin, env, join(dir, 'home'));
    const rows = results.map(r => '| ' + r.alias + ' | ' + r.method + ' | ' + r.host + ' | ' + (r.status ?? 'none') + ' | ' + (r.ok ? 'ok' : 'failed') + ' |');
    for (const r of results) console.log(r.alias + ' ' + r.method + ' ' + r.host + ' ' + (r.status ?? 'none') + ' ' + (r.ok ? 'ok' : 'failed'));
    if (env.GITHUB_STEP_SUMMARY)
      appendFileSync(env.GITHUB_STEP_SUMMARY, ['### AgentSecret checks', '', '| Alias | Method | Host | Status | Result |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n'));
    const failed = results.filter(r => !r.ok).length;
    if (failed) throw Error(failed + ' AgentSecret check(s) failed');
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
