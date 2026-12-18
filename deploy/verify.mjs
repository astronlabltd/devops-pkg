// Read only the regular files and local PAX records produced by build.yml.
// Archive paths are keys, never filesystem destinations.
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync,
  readFileSync, readSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseManifest } from './manifest.mjs';
import { pipeline } from 'node:stream/promises';

const { RUNNER_TEMP, EXPECTED, STAGE, GITHUB_OUTPUT } = process.env;
const archive = join(RUNNER_TEMP, 'incoming/build.tar');
const delivery = join(RUNNER_TEMP, 'delivery');
const hash = createHash('sha256');
for await (const chunk of createReadStream(archive)) hash.update(chunk);
const digest = hash.digest('hex');
if (EXPECTED !== digest || !readFileSync(archive + '.sha256').equals(Buffer.from(digest + '  build.tar\n')))
  throw Error('Build digest mismatch');

function requireSafe(condition) {
  if (!condition) throw Error('Unsafe or duplicate tar entry');
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function octal(bytes) {
  const text = bytes.toString('latin1');
  requireSafe(/^[0-7]+\0 *$/.test(text));
  return parseInt(text, 8);
}

function paxPath(bytes) {
  let path;
  for (let i = 0; i < bytes.length;) {
    const space = bytes.indexOf(32, i);
    requireSafe(space > i);
    const length = bytes.toString('latin1', i, space);
    requireSafe(/^[1-9][0-9]*$/.test(length));
    const end = i + Number(length);
    requireSafe(end > space + 1 && end <= bytes.length && bytes[end - 1] === 10);
    const record = utf8.decode(bytes.subarray(space + 1, end - 1));
    if (record.startsWith('path=')) {
      requireSafe(path === undefined);
      path = record.slice(5);
    } else requireSafe(record.startsWith('mtime='));
    i = end;
  }
  return path;
}

const fd = openSync(archive, 'r');
const total = fstatSync(fd).size;
function read(offset, size) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size;) {
    const n = readSync(fd, bytes, i, size - i, offset + i);
    requireSafe(n > 0);
    i += n;
  }
  return bytes;
}

function indexTar() {
  const files = new Map();
  const zero = Buffer.alloc(512);
  let pending = null;
  for (let offset = 0; ; ) {
    const header = read(offset, 512);
    offset += 512;
    if (header.equals(zero)) {
      requireSafe(!pending && read(offset, 512).equals(zero));
      return files;
    }
    const checksum = octal(header.subarray(148, 156));
    header.fill(32, 148, 156);
    requireSafe(header.reduce((sum, byte) => sum + byte, 0) === checksum);
    requireSafe(header.toString('latin1', 257, 265) === 'ustar\0' + '00');
    const size = octal(header.subarray(124, 136));
    requireSafe(offset + size <= total);
    if (header[156] === 120) { // Local PAX extended header (x)
      requireSafe(!pending && size <= 65536);
      pending = { path: paxPath(read(offset, size)) };
    } else {
      requireSafe(header[156] === 48 || header[156] === 0);
      const field = (start, end) => utf8.decode(header.subarray(start, end)).replace(/\0+$/, '');
      const prefix = field(345, 500);
      const name = pending?.path ?? ((prefix ? prefix + '/' : '') + field(0, 100));
      pending = null;
      requireSafe(!files.has(name) && !/[\\\0]/.test(name) &&
        name.split('/').every(part => part && part !== '.' && part !== '..'));
      files.set(name, { offset, size });
    }
    offset += Math.ceil(size / 512) * 512;
  }
}

const files = indexTar();
const manifest = files.get('.devops/deploy.json');
if (!manifest || manifest.size > 4096) throw Error('Missing or oversized deploy manifest');
const config = parseManifest(utf8.decode(read(manifest.offset, manifest.size)));
const { target, name, d1, smoke } = config;
closeSync(fd);
if (target === 'cloudflare-worker') {
  if (!['staging', 'production'].includes(STAGE)) throw Error('Invalid stage');
  for (const db of d1 ?? []) {
    if (db.database_id[STAGE] === null)
      throw Error('D1 binding ' + db.binding + ' has no database_id for ' + STAGE + '. Provision it before release.');
  }
}
mkdirSync(delivery, { mode: 0o700 });

async function extract(key, destination) {
  const member = files.get(key);
  if (!member) throw Error('Missing ' + key);
  const { offset, size } = member;
  const source = size ? createReadStream(archive, { start: offset, end: offset + size - 1 }) : [];
  await pipeline(source, createWriteStream(join(delivery, destination), { flags: 'wx' }));
}

const payload = { 'cloudflare-worker': 'worker.mjs', 'android-aab': 'app.aab' }[target];
if (payload) await extract(payload, payload);
const outputs = ['target=' + target];
if (target === 'cloudflare-worker') {
  const worker = { name: name + '-' + STAGE };
  if (d1) {
    worker.d1_databases = [];
    for (const [i, db] of d1.entries()) {
      const dir = 'migrations-' + i;
      mkdirSync(join(delivery, dir));
      const prefix = db.migrations_dir + '/';
      let count = 0;
      for (const key of files.keys()) {
        if (!key.startsWith(prefix) || !/\.sql$/i.test(key)) continue;
        const file = key.slice(prefix.length);
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.sql$/.test(file)) throw Error('Invalid migration path');
        await extract(key, join(dir, file));
        count++;
      }
      if (!count) throw Error('Missing D1 migrations');
      worker.d1_databases.push({
        binding: db.binding, database_name: db.database_name,
        database_id: db.database_id[STAGE], migrations_dir: dir
      });
    }
    outputs.push('backup_bucket=' + config.backup_bucket);
  }
  if (smoke) outputs.push('smoke_url=' + smoke.url[STAGE], 'expect_status=' + smoke.expect_status);
  writeFileSync(join(delivery, 'wrangler.json'), JSON.stringify({
    main: 'worker.mjs', compatibility_date: config.compatibility_date ?? '2025-01-01',
    compatibility_flags: config.compatibility_flags, keep_vars: config.keep_vars,
    triggers: config.triggers, env: { [STAGE]: worker }
  }));
}
appendFileSync(GITHUB_OUTPUT, outputs.join('\n') + '\n');
