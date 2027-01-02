#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { resolve4, resolve6, resolveCname } from 'node:dns/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openBuild } from './build-tar.mjs';

const full = (pattern, value) => typeof value === 'string' && pattern.test(value) && pattern.exec(value)?.[0] === value;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hiddenEmail = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function requireMatch(name, value, pattern) {
  if (!full(pattern, value)) throw Error('Invalid ' + name);
  return value;
}

function optionalString(name, value) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw Error('Invalid ' + name);
  return value;
}

function parseInputs(env) {
  const mode = requireMatch('MODE', env.MODE, /^(?:check|upload|go-live)$/);
  const worker = requireMatch('WORKER', env.WORKER, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  const account = requireMatch('ACCOUNT_ID', env.ACCOUNT_ID, /^[0-9a-f]{32}$/);
  const domain = optionalString('DOMAIN', env.DOMAIN);
  if (domain && !full(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/, domain))
    throw Error('Invalid DOMAIN');
  if (mode !== 'go-live' && domain) throw Error('DOMAIN is not used in ' + mode + ' mode');
  const version = optionalString('VERSION', env.VERSION);
  if (mode === 'go-live') requireMatch('VERSION', version, uuid);
  else if (version !== '') throw Error('VERSION is not used in ' + mode + ' mode');
  let artifact, expected, compatibilityDate, htmlHandling, notFoundHandling;
  if (mode !== 'go-live') {
    artifact = requireMatch('ARTIFACT', env.ARTIFACT, /^build-[0-9]+-[0-9]+$/);
    expected = requireMatch('EXPECTED', env.EXPECTED, /^[0-9a-f]{64}$/);
    compatibilityDate = requireMatch('COMPATIBILITY_DATE', env.COMPATIBILITY_DATE, /^\d{4}-\d{2}-\d{2}$/);
    const parsedDate = new Date(compatibilityDate + 'T00:00:00Z');
    if (Number.isNaN(parsedDate.valueOf()) || parsedDate.toISOString().slice(0, 10) !== compatibilityDate)
      throw Error('Invalid COMPATIBILITY_DATE');
    htmlHandling = requireMatch('HTML_HANDLING', env.HTML_HANDLING, /^(?:auto-trailing-slash|force-trailing-slash|drop-trailing-slash|none)$/);
    notFoundHandling = requireMatch('NOT_FOUND_HANDLING', env.NOT_FOUND_HANDLING, /^(?:none|404-page|single-page-application)$/);
  }
  const token = optionalString('CLOUDFLARE_API_TOKEN', env.CLOUDFLARE_API_TOKEN);
  if (token && !full(/^[\x21-\x7e]+$/, token)) throw Error('Invalid CLOUDFLARE_API_TOKEN');
  if ((mode === 'upload' || mode === 'go-live') && !token) throw Error('Missing CLOUDFLARE_API_TOKEN');
  if (mode !== 'go-live') {
    requireMatch('GITHUB_REPOSITORY', env.GITHUB_REPOSITORY, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
    requireMatch('GITHUB_SHA', env.GITHUB_SHA, /^[0-9a-f]{40}$/);
  }
  if (mode !== 'go-live') {
    for (const name of ['RUNNER_TEMP', 'GITHUB_WORKSPACE'])
      if (typeof env[name] !== 'string' || !isAbsolute(env[name])) throw Error('Invalid ' + name);
    if (typeof env.PATH !== 'string' || !env.PATH || /[\r\n\0]/.test(env.PATH)) throw Error('Invalid PATH');
  } else if (['ARTIFACT', 'EXPECTED', 'COMPATIBILITY_DATE'].some(name => optionalString(name, env[name]) !== '')) {
    throw Error('Artifact inputs are not used in go-live mode');
  }
  if (typeof env.GITHUB_OUTPUT !== 'string' || !isAbsolute(env.GITHUB_OUTPUT)) throw Error('Invalid GITHUB_OUTPUT');
  const summary = optionalString('GITHUB_STEP_SUMMARY', env.GITHUB_STEP_SUMMARY);
  if (summary && !isAbsolute(summary)) throw Error('Invalid GITHUB_STEP_SUMMARY');
  return { mode, worker, account, domain, version, artifact, expected, compatibilityDate, htmlHandling, notFoundHandling, token };
}

function spawnWrangler(command, args, options) {
  return spawnSync(command, args, { ...options, encoding: 'utf8', maxBuffer: 8 << 20 });
}

function redact(value, token = '') {
  let text = String(value ?? '').replace(hiddenEmail, '(hidden)');
  if (token) text = text.replaceAll(token, '(hidden)');
  return text;
}

function validateSitePath(key) {
  if (key === '_worker.js') throw Error('Static sites may not contain top-level _worker.js');
  if (key === '.assetsignore') return;
  if (key === '.well-known') throw Error('Top-level .well-known must be a directory');
  const parts = key.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].startsWith('.')) continue;
    if (i === 0 && parts[i] === '.well-known') continue;
    throw Error('Hidden website path is not allowed: ' + key);
  }
}

async function uploadSite(input, env, deps) {
  const website = join(env.RUNNER_TEMP, 'website');
  try {
    rmSync(website, { recursive: true, force: true });
    mkdirSync(website, { mode: 0o700 });
    const archive = join(env.RUNNER_TEMP, 'incoming/build.tar');
    const build = await openBuild(archive, input.expected);
    try {
      const keys = [...build.files.keys()].filter(key => key !== '.devops/deploy.json');
      if (!keys.length) throw Error('Website site is empty');
      for (const key of keys) validateSitePath(key);
      const site = join(website, 'site');
      mkdirSync(site, { mode: 0o700 });
      for (const key of keys) {
        const destination = join(site, ...key.split('/'));
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        await build.extract(key, destination);
      }
      writeFileSync(join(website, 'wrangler.json'), JSON.stringify({
        name: input.worker,
        account_id: input.account,
        compatibility_date: input.compatibilityDate,
        assets: {
          directory: './site',
          html_handling: input.htmlHandling,
          not_found_handling: input.notFoundHandling
        }
      }));
      const outputFile = join(website, 'wrangler-output.ndjson');
      symlinkSync('/dev/null', join(website, 'tool.log'));
      const wranglerEnv = {
        PATH: env.PATH,
        HOME: website,
        CI: 'true',
        WRANGLER_SEND_METRICS: 'false',
        WRANGLER_LOG_PATH: join(website, 'tool.log'),
        WRANGLER_OUTPUT_FILE_PATH: outputFile
      };
      if (input.mode === 'upload') {
        wranglerEnv.CLOUDFLARE_API_TOKEN = input.token;
        wranglerEnv.CLOUDFLARE_ACCOUNT_ID = input.account;
      }
      const message = env.GITHUB_REPOSITORY + '@' + env.GITHUB_SHA;
      const args = ['versions', 'upload', '--config', 'wrangler.json', '--message', message];
      if (input.mode === 'check') args.push('--dry-run');
      const result = await (deps.wrangler ?? spawnWrangler)(
        join(env.GITHUB_WORKSPACE, 'hub/deploy/wrangler/node_modules/.bin/wrangler'), args,
        { cwd: website, env: wranglerEnv }
      );
      if (result?.error || result?.status !== 0) {
        const lines = [result?.stdout, result?.stderr, result?.error?.message].filter(Boolean)
          .join('\n').split(/\r?\n/).slice(-40).map(line => redact(line, input.token)).join(' | ');
        throw Error('Wrangler versions upload failed' + (lines ? ': ' + lines : ''));
      }
      if (input.mode === 'check') {
        if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY,
          '### Static website check\n\n- ' + keys.length + ' files pass for Worker `' + input.worker + '`. Nothing was uploaded.\n');
        return;
      }
      let records;
      try { records = readFileSync(outputFile, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
      catch { throw Error('Wrangler did not return valid version output'); }
      const uploaded = records.filter(record => record?.type === 'version-upload');
      if (uploaded.length !== 1 || !full(uuid, uploaded[0].version_id))
        throw Error('Wrangler did not return exactly one valid uploaded version');
      let preview = uploaded[0].preview_url;
      if (preview !== undefined) {
        if (typeof preview !== 'string') throw Error('Wrangler returned an invalid preview URL');
        let url;
        try { url = new URL(preview); } catch { throw Error('Wrangler returned an invalid preview URL'); }
        if (url.protocol !== 'https:' || url.username || url.password) throw Error('Wrangler returned an invalid preview URL');
        preview = url.href;
      }
      const version = uploaded[0].version_id;
      appendFileSync(env.GITHUB_OUTPUT, 'version=' + version + '\n');
      const lines = [
        '### Static website upload', '',
        '- Worker: `' + input.worker + '`',
        '- Version: `' + version + '`',
        '- Commit: `' + message + '`',
        '- Files: ' + keys.length,
        ...(preview ? ['- Preview: ' + preview] : []),
        '- Nothing is live yet.',
        '- Run `go-live` with version `' + version + '` to make it live.'
      ];
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
      return version;
    } finally {
      build.close();
    }
  } finally {
    rmSync(website, { recursive: true, force: true });
  }
}

async function dnsAnswers(domain, resolve) {
  const types = ['A', 'AAAA', 'CNAME'];
  const results = await Promise.all(types.map(async type => {
    try { return { type, answers: await resolve(domain, type) }; }
    catch (error) { return { type, error }; }
  }));
  for (const { type, error } of results) {
    if (!error) continue;
    if (error.code === 'ENOTFOUND' || error.code === 'ENODATA') continue;
    throw Error('DNS check refused for ' + domain + ' (' + type + ': ' + (error.code ?? 'error') + ')');
  }
  if (results.some(result => !result.error && !Array.isArray(result.answers)))
    throw Error('DNS check refused for ' + domain + ': invalid DNS answer');
  if (results.some(result => Array.isArray(result.answers) && result.answers.length))
    throw Error('DNS check refused: ' + domain + ' already has DNS records');
}

function entries(result, label) {
  const list = Array.isArray(result) ? result : result?.domains;
  if (!Array.isArray(list)) throw Error('Cloudflare returned invalid ' + label);
  return list;
}

function liveVersions(deployments) {
  const live = deployments?.[0];
  if (!live || !Array.isArray(live.versions) || !live.versions.length ||
      live.versions.some(item => !full(uuid, item.version_id) || !Number.isInteger(item.percentage) || item.percentage < 0 || item.percentage > 100) ||
      live.versions.reduce((sum, item) => sum + item.percentage, 0) !== 100)
    throw Error('Cloudflare returned no valid live Worker deployment');
  return live.versions;
}

async function goLive(input, env, deps) {
  const fetchImpl = deps.fetch ?? fetch;
  const resolve = deps.resolve ?? ((host, type) => ({ A: resolve4, AAAA: resolve6, CNAME: resolveCname })[type](host));
  const base = 'https://api.cloudflare.com/client/v4';
  const root = '/accounts/' + input.account;
  const script = root + '/workers/scripts/' + input.worker;
  async function call(method, label, path, body) {
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: { authorization: 'Bearer ' + input.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000)
      });
    } catch (error) {
      throw Error(method + ' ' + label + ' failed: ' + redact(error?.message ?? 'request error', input.token));
    }
    let data;
    try { data = JSON.parse(await response.text()); } catch { data = null; }
    if (!response.ok || data?.success !== true) {
      const errors = Array.isArray(data?.errors) ? data.errors.map(error => {
        if (!error || typeof error !== 'object') return 'no detail';
        return (typeof error.code === 'number' ? error.code + ': ' : '') + redact(error.message ?? 'no detail', input.token);
      }).join('; ') : data ? 'no Cloudflare detail' : 'invalid JSON response';
      throw Error(method + ' ' + label + ' failed with HTTP ' + response.status + ': ' + errors);
    }
    return data.result;
  }

  const versionResult = await call('GET', 'version', script + '/versions/' + input.version);
  if (!versionResult || versionResult.id !== input.version) throw Error('GET version returned a different version');
  const message = versionResult.metadata?.annotations?.['workers/message'] ?? versionResult.annotations?.['workers/message'] ?? '';
  let attach = false, domainAlready = false;
  if (input.domain) {
    const domains = entries(await call('GET', 'domains', root + '/workers/domains?hostname=' + encodeURIComponent(input.domain)), 'Worker domains');
    const matches = domains.filter(item => item?.hostname === input.domain);
    if (matches.some(item => typeof item.service !== 'string' || !item.service))
      throw Error('Cloudflare returned an invalid Worker domain service');
    const other = matches.find(item => item.service !== input.worker);
    if (other) throw Error('Domain ' + input.domain + ' is attached to Worker ' + String(other.service));
    domainAlready = matches.some(item => item.service === input.worker);
    if (!domainAlready) {
      await dnsAnswers(input.domain, resolve);
      attach = true;
    }
  }
  const before = liveVersions((await call('GET', 'deployments', script + '/deployments'))?.deployments);
  const alreadyLive = before.some(item => item.version_id === input.version && item.percentage === 100) &&
    before.every(item => item.version_id === input.version || item.percentage === 0);
  let madeLive = false;
  if (!alreadyLive) {
    await call('POST', 'deployments', script + '/deployments', {
      strategy: 'percentage', versions: [{ version_id: input.version, percentage: 100 }]
    });
    madeLive = true;
  }
  const after = liveVersions((await call('GET', 'deployments', script + '/deployments'))?.deployments);
  if (after.length !== 1 || after[0].version_id !== input.version || after[0].percentage !== 100)
    throw Error('Worker deployment did not become exactly ' + input.version + ' at 100%');
  if (attach) {
    try {
      await call('PUT', 'domain', root + '/workers/domains', { hostname: input.domain, service: input.worker });
      const check = entries(await call('GET', 'domains', root + '/workers/domains?hostname=' + encodeURIComponent(input.domain)), 'Worker domains');
      if (!check.some(item => item?.hostname === input.domain && item.service === input.worker))
        throw Error('Cloudflare did not attach the domain to this Worker');
    } catch (error) {
      throw Error('Version ' + input.version + ' is live but address ' + input.domain + ' was not attached: ' + error.message);
    }
  }
  appendFileSync(env.GITHUB_OUTPUT, 'version=' + input.version + '\n');
  const previous = before.map(item => '`' + item.version_id + '` at ' + item.percentage + '%').join(', ') || 'none';
  const summary = [
    '### Static website go-live', '',
    '- Worker: `' + input.worker + '`',
    '- Version: `' + input.version + '`',
    '- Message: ' + (message ? '`' + redact(message, input.token) + '`' : '(none)'),
    '- Previous live version(s): ' + previous + '. Going back means running `go-live` with that id.',
    '- Domain: ' + (input.domain ? (domainAlready ? '`' + input.domain + '` already attached to this Worker.' : '`' + input.domain + '` attached to this Worker.') : 'No custom domain requested.'),
    ...(madeLive ? [] : ['- This version was already live at 100%.'])
  ];
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  return input.version;
}

export async function run(env = process.env, deps = {}) {
  const input = parseInputs(env);
  if (input.mode === 'go-live') return goLive(input, env, deps);
  return uploadSite(input, env, deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(error => {
    console.error(String(error?.message ?? error).replace(/\s+/g, ' ').trim());
    process.exitCode = 1;
  });
}
