#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const workflow = '.github/workflows/ci.yml';
const script = 'scripts/ci.sh';
const manifest = '.devops/deploy.json';
const marker = '.devops/tier';
const shaPattern = /^[a-f0-9]{40}$/;
const read = file => readFileSync(file, 'utf8');
const template = name => read(new URL('../templates/' + name, import.meta.url));
const fail = message => { throw new Error(message); };

function pin(dir, options) {
  let sha = options['hub-sha'];
  if (sha === undefined) {
    const lock = ['hub.lock', join(dir, 'hub.lock')].find(file => existsSync(file));
    if (lock) sha = read(lock).trim();
  }
  if (sha !== undefined && !shaPattern.test(sha)) fail('Expected a full lowercase commit SHA');
  return sha;
}

function render(tier, sha) {
  return template(tier + '.yml').replaceAll('HUB_SHA', sha);
}

// Check every path component before writing, including dangling links.
function safeFile(root, name) {
  let path = root;
  for (const part of name.split('/')) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) fail('Refusing symlink ' + path);
  }
  return path;
}

function scaffold(dir, tier, options, log) {
  if (!['skip', 'verify', 'release'].includes(tier)) fail('Expected --tier release|verify|skip');
  const files = new Map();
  if (tier === 'skip') {
    if (existsSync(join(dir, workflow)) && read(join(dir, workflow)).includes('astronlabltd/devops-pkg/'))
      fail('Remove existing hub calls before marking skip');
    files.set(marker, template('tier'));
  } else {
    const sha = pin(dir, options) ?? fail('Provide --hub-sha or hub.lock');
    files.set(workflow, render(tier, sha));
    files.set(script, template('ci.sh'));
    if (tier === 'release') files.set(manifest, template('deploy.json'));
    if (existsSync(join(dir, marker))) files.set(marker, tier + '\n');
  }
  const writes = [];
  for (const [name, data] of files) {
    const path = safeFile(dir, name);
    if (existsSync(path)) {
      if (read(path) === data) continue;
      if (!options.force) fail('Refusing to overwrite ' + path + ' without --force');
    }
    writes.push({ path, data, name });
  }
  for (const { path, data, name } of writes) {
    log('write ' + path);
    if (options['dry-run']) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: options.force ? 'w' : 'wx', mode: name === script ? 0o755 : 0o644 });
  }
}

export function audit(dir, options = {}) {
  let tier = 'unknown', sha = null;
  const result = drift => ({ dir, tier, sha, drift });
  try {
    const get = name => {
      const path = safeFile(dir, name);
      return existsSync(path) ? read(path) : null;
    };
    const ci = get(workflow);
    const declared = get(marker)?.trim();
    if (declared === 'skip') {
      tier = 'skip';
      return result(ci?.includes('astronlabltd/devops-pkg/') ? 'broken' : 'ok');
    }
    if (ci === null || !ci.includes('astronlabltd/devops-pkg/')) return result('missing');
    const calls = [...ci.matchAll(/^\s*uses:\s*astronlabltd\/devops-pkg\/\.github\/workflows\/(build|release)\.yml@([^\s#]+)/gm)];
    tier = calls.some(match => match[1] === 'release') ? 'release' : 'verify';
    sha = calls.find(match => match[1] === 'build')?.[2] ?? null;
    if (!shaPattern.test(sha) || calls.some(match => match[2] !== sha) ||
        calls.length !== (tier === 'release' ? 2 : 1) || (declared && declared !== tier))
      return result('broken');
    if (get(script) === null) return result('missing');
    if (tier === 'release') {
      const data = get(manifest);
      if (data === null) return result('missing');
      const config = JSON.parse(data);
      const schema = JSON.parse(read(new URL('../schemas/deploy.schema.json', import.meta.url)));
      if (!schema.oneOf.some(rule => Object.keys(config).length === rule.required.length &&
          rule.required.every(key => {
            const field = rule.properties[key];
            return typeof config[key] === 'string' && (field.const !== undefined
              ? config[key] === field.const : new RegExp(field.pattern).test(config[key]));
          }))) return result('broken');
    }
    return result(ci === render(tier, pin(dir, options) ?? sha) ? 'ok' : 'stale');
  } catch {
    return result('broken');
  }
}

function execute(program, args, input) {
  const result = spawnSync(program, args, {
    input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '', BW_NOINTERACTION: 'true' }
  });
  if (result.status !== 0 || result.error) fail('Command failed');
  return result.stdout;
}

export function pushSecrets(repo, file, exec = execute) {
  if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9_][\w.-]*$/.test(repo)) fail('Expected owner/repo');
  let map;
  try { map = JSON.parse(read(file)); } catch { fail('Invalid secret map'); }
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length) fail('Invalid secret map');
  const plans = Object.entries(map).map(([name, ref]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name) || /^github_/i.test(name) ||
        typeof ref !== 'string') fail('Invalid secret mapping');
    const parts = /^(bws|bw):([A-Za-z0-9][\w.-]*)(?:\/([^/\r\n]+))?$/.exec(ref);
    if (!parts || (parts[1] === 'bws' && parts[3]) || (parts[1] === 'bw' && !parts[3]))
      fail('Expected bws:secret-id or bw:item-id/field');
    return [name, ...parts.slice(1)];
  });
  for (const [name, provider, id, field] of plans) {
    try {
      const item = provider === 'bws'
        ? JSON.parse(exec('bws', ['secret', 'get', id, '--output', 'json']))
        : JSON.parse(exec('bw', ['get', 'item', id]));
      const value = provider === 'bws' ? item.value
        : item.fields?.find(f => f.name === field)?.value ?? item.login?.[field];
      if (typeof value !== 'string' || !value.length) fail('Missing value');
      exec('gh', ['secret', 'set', name, '--repo', repo], Buffer.from(value));
    } catch {
      // Tool errors can contain raw child output and even the complete input.
      fail('Secret transfer failed for ' + name);
    }
  }
}

export function main(args, { log = console.log, exec } = {}) {
  const { values, positionals: [command, ...paths] } = parseArgs({
    args, allowPositionals: true,
    options: {
      'hub-sha': { type: 'string' }, tier: { type: 'string' }, map: { type: 'string' },
      'dry-run': { type: 'boolean' }, force: { type: 'boolean' }, json: { type: 'boolean' }
    }
  });
  if ((command === 'new' || command === 'adopt') && paths.length === 1)
    return scaffold(paths[0], values.tier ?? (command === 'new' ? 'release' : undefined), values, log);
  if (command === 'audit' && paths.length) {
    const rows = paths.map(dir => audit(dir, values));
    if (values.json) log(JSON.stringify(rows));
    else for (const { dir, tier, sha, drift } of rows) log([dir, tier, sha ?? '-', drift].join('\t'));
    return;
  }
  if (command === 'secrets' && paths.length === 2 && paths[0] === 'push' && values.map && !values['dry-run'])
    return pushSecrets(paths[1], values.map, exec);
  fail('Usage: devops.mjs new DIR | adopt DIR --tier TIER | audit DIR... | secrets push OWNER/REPO --map FILE');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
