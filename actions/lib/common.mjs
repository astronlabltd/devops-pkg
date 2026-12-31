import { appendFileSync, closeSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve, relative, sep } from 'node:path';

export class Failure extends Error {}

export function runMain(main) {
  Promise.resolve().then(main).catch(error => {
    if (error instanceof Failure) console.error(error.message);
    else console.error(`Unexpected error (${error?.code || error?.name || 'Error'})`);
    process.exitCode = 1;
  });
}

export function input(name, fallback) {
  const value = process.env[`INPUT_${name.toUpperCase().replaceAll('-', '_')}`];
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Failure(`Missing input ${name}`);
  }
  return value;
}

export function artifactName() {
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(input('name'))) throw new Failure('Artifact name is invalid');
}

export function baseDirectory() {
  return resolve(process.env.GITHUB_WORKSPACE || process.cwd());
}

export function inputPath(value) {
  checkPathText(value);
  return resolve(baseDirectory(), value);
}

export function output(name, value) {
  if (/[\r\n]/.test(value)) throw new Failure('Output path contains a newline');
  const file = process.env.GITHUB_OUTPUT;
  if (!file) throw new Failure('GITHUB_OUTPUT is missing');
  appendFileSync(file, `${name}=${value}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function safeName(name) {
  return typeof name === 'string' && name.length > 0 && !/[\u0000-\u001f\u007f-\u009f\\\ufffd]/u.test(name) && !name.includes('##[');
}

export function safeRelativeName(name) {
  if (!safeName(name) || isAbsolute(name) || /^[A-Za-z]:/.test(name)) return false;
  const parts = name.split('/');
  return parts.every(part => part && part !== '.' && part !== '..');
}

export function checkPathText(value) {
  if (!safeName(value)) throw new Failure('Path contains an unsafe character');
}

export function readChunks(path, use) {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let count; (count = readSync(fd, buffer, 0, buffer.length, null));) use(buffer.subarray(0, count));
  } finally { closeSync(fd); }
}

export function digestFile(path) {
  // Read in chunks: Node cannot hold a file over 2 GiB in one buffer.
  const hash = createHash('sha256');
  readChunks(path, bytes => hash.update(bytes));
  return hash.digest('hex');
}

export function decodeUtf8(bytes, failure) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Failure(failure); }
}

export function walkFiles(root) {
  const files = new Map();
  const problems = [];
  function visit(dir, prefix = '') {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch { problems.push({ name: prefix || '.', kind: 'unreadable directory' }); return; }
    for (const entry of entries) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (!safeRelativeName(name)) { problems.push({ name: 'unsafe name', kind: 'unsafe name' }); continue; }
      let info;
      try { info = lstatSync(full); } catch { problems.push({ name, kind: 'unreadable file' }); continue; }
      if (info.isSymbolicLink()) problems.push({ name, kind: 'symlink' });
      else if (info.isDirectory()) visit(full, name);
      else if (info.isFile()) files.set(name, full);
      else problems.push({ name, kind: 'special file' });
    }
  }
  visit(root);
  return { files, problems };
}

export function isInside(parent, candidate) {
  const part = relative(parent, candidate);
  return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part));
}
