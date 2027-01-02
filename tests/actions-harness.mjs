import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import { parseWorkflow } from '../scripts/workflow-yaml.mjs';

export function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'action-harness-'));
  mkdirSync(join(root, 'tmp'));
  return root;
}

export function evaluate(value, inputs, steps, github) {
  if (typeof value !== 'string') return value;
  const match = /^\$\{\{\s*(.*?)\s*\}\}$/.exec(value);
  if (!match) return value;
  const expression = match[1];
  if (expression.startsWith('inputs.')) return inputs[expression.slice(7)];
  if (expression === 'github.token') return github.token || '';
  const outputMatch = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(expression);
  if (outputMatch) return steps[outputMatch[1]]?.[outputMatch[2]] || '';
  throw new Error('Unsupported harness expression');
}

function outputMap(file) {
  if (!existsSync(file)) return {};
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedArtifactZip(bytes, filename) {
  const name = Buffer.from(filename, 'utf8'), compressed = deflateRawSync(bytes), crc = crc32(bytes);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 6);
  local.writeUInt16LE(8, 8); local.writeUInt16LE(name.length, 26);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(compressed.length, 8); descriptor.writeUInt32LE(bytes.length, 12);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(name.length, 28);
  const centralOffset = local.length + name.length + compressed.length + descriptor.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, compressed, descriptor, central, name, end]);
}

export function runAction(name, supplied, base = {}) {
  const actionPath = resolve('actions', name);
  const doc = parseWorkflow(readFileSync(join(actionPath, 'action.yml'), 'utf8')).root;
  const inputs = {};
  for (const [key, spec] of Object.entries(doc.inputs || {})) {
    if (Object.hasOwn(supplied, key)) inputs[key] = String(supplied[key]);
    else if (spec.default !== undefined) inputs[key] = String(evaluate(spec.default, inputs, {}, base.github || {}));
    else if (spec.required === 'true') throw new Error(`Missing harness input ${key}`);
    else inputs[key] = '';
  }
  const root = base.workspace || workspace();
  const temp = base.temp || join(root, 'tmp');
  mkdirSync(temp, { recursive: true });
  const steps = {};
  const results = [];
  let failed = false;
  let downloadCount = 0;
  for (const step of doc.runs.steps) {
    if (step.if === 'always()') {
      // always() runs even after a prior step failed.
    } else if (failed) continue;
    else if (step.if !== undefined) {
      const condition = /^steps\.([\w-]+)\.outputs\.([\w-]+) == 'true'$/.exec(step.if);
      if (!condition || steps[condition[1]]?.[condition[2]] !== 'true') continue;
    }
    const stepInputs = Object.fromEntries(Object.entries(step.with || {}).map(([key, value]) =>
      [key, evaluate(value, inputs, steps, base.github || {})]));
    if (step.uses?.startsWith('actions/upload-artifact@')) {
      const path = resolve(root, stepInputs.path);
      const artifacts = base.artifacts || (base.artifacts = new Map());
      if (!existsSync(path)) { results.push({ status: 1, stdout: '', stderr: 'missing artifact' }); failed = true; continue; }
      artifacts.set(stepInputs.name, { bytes: readFileSync(path), name: stepInputs.name, filename: basename(path) });
      results.push({ status: 0, stdout: '', stderr: '' });
      continue;
    }
    if (step.uses?.startsWith('actions/download-artifact@')) {
      const path = resolve(root, stepInputs.path);
      mkdirSync(path, { recursive: true });
      const artifacts = base.artifacts || new Map();
      const matches = [...artifacts.values()].filter(artifact => artifact.name === stepInputs.pattern);
      for (const artifact of matches) {
        const stored = stepInputs['skip-decompress'] === 'true'
          ? artifact.stored || storedArtifactZip(artifact.bytes, artifact.filename || `${artifact.name}.bin`)
          : artifact.bytes;
        writeFileSync(join(path, artifact.filename || `${artifact.name}.bin`), stored, { flag: 'wx' });
        (base.downloads || (base.downloads = [])).push(path);
      }
      results.push({ status: 0, stdout: '', stderr: '' });
      downloadCount++;
      base.onDownload?.(downloadCount);
      continue;
    }
    const outputFile = join(temp, `harness-${results.length}.output`);
    writeFileSync(outputFile, '');
    const env = {
      ...process.env, GITHUB_WORKSPACE: root, RUNNER_TEMP: temp, GITHUB_ACTION_PATH: actionPath,
      GITHUB_OUTPUT: outputFile, ...(base.env || {})
    };
    for (const [key, value] of Object.entries(step.env || {}))
      env[key] = String(evaluate(value, inputs, steps, base.github || {}));
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd: root, env, encoding: 'utf8', timeout: base.shellTimeout || 15000
    });
    const row = { status: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error };
    results.push(row);
    if (step.id) steps[step.id] = outputMap(outputFile);
    if (row.status !== 0) failed = true;
  }
  const outputs = Object.fromEntries(Object.entries(doc.outputs || {}).map(([key, spec]) =>
    [key, evaluate(spec.value, inputs, steps, base.github || {})]));
  return { status: failed ? 1 : 0, results, outputs, steps, root, temp, artifacts: base.artifacts, downloads: base.downloads || [] };
}

export function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: null, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  if (result.status !== 0) throw new Error('fixture git command failed');
  return result.stdout;
}

export function makeRepo(root, files = { 'file.txt': 'source bytes\n' }) {
  const work = join(root, 'repo');
  const bare = join(root, 'owner', 'repo.git');
  mkdirSync(work, { recursive: true });
  git(work, 'init', '-q');
  git(work, 'config', 'user.name', 'Fixture');
  git(work, 'config', 'user.email', 'fixture@example.invalid');
  for (const [name, content] of Object.entries(files)) {
    const path = join(work, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
  }
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'fixture');
  const commit = git(work, 'rev-parse', 'HEAD').toString('ascii').trim();
  mkdirSync(join(root, 'owner'), { recursive: true });
  git(work, 'clone', '--bare', work, bare);
  return { work, bare, commit };
}
