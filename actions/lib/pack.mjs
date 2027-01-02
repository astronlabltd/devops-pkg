import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, readSync, rmSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { Failure, input, inputPath, isInside, output, safeRelativeName, runMain } from './common.mjs';

const blockSize = 512;
const maxSize = 8 * 1024 ** 3;
function textField(header, offset, length, value) {
  const bytes = Buffer.from(value, 'ascii');
  if (bytes.length > length) throw new Failure('Tar header field is too long');
  bytes.copy(header, offset);
}
function octalField(header, offset, length, value) {
  const text = Math.max(0, value).toString(8).padStart(length - 1, '0') + '\0';
  if (text.length > length) throw new Failure('Tar size is too large');
  textField(header, offset, length, text);
}
function header(name, type, size, mode) {
  const result = Buffer.alloc(blockSize);
  textField(result, 0, 100, name);
  octalField(result, 100, 8, mode);
  octalField(result, 108, 8, 0);
  octalField(result, 116, 8, 0);
  octalField(result, 124, 12, size);
  octalField(result, 136, 12, 0);
  result.fill(32, 148, 156);
  result[156] = type.charCodeAt(0);
  textField(result, 257, 6, 'ustar\0');
  textField(result, 263, 2, '00');
  const checksum = result.reduce((sum, byte) => sum + byte, 0);
  textField(result, 148, 8, checksum.toString(8).padStart(6, '0') + '\0 ');
  return result;
}
function paxRecord(key, value) {
  const body = Buffer.from(`${key}=${value}\n`, 'utf8');
  let length = body.length + 2;
  while (String(length).length + 1 + body.length !== length)
    length = String(length).length + 1 + body.length;
  return Buffer.from(`${length} ${body.toString('utf8')}`, 'utf8');
}
function padLength(length) { return (blockSize - length % blockSize) % blockSize; }

runMain(() => {
  const source = inputPath(input('directory'));
  const archive = inputPath(input('archive'));
  if (!existsSync(source) || !lstatSync(source).isDirectory()) throw new Failure('Source directory is missing');
  const root = realpathSync(source);
  if (isInside(root, resolve(archive))) throw new Failure('Archive must be outside the source directory');
  mkdirSync(dirname(archive), { recursive: true });
  if (isInside(root, realpathSync(dirname(archive))))
    throw new Failure('Archive must be outside the source directory');
  const items = [];
  function visit(dir, prefix = '') {
    for (const name of readdirSync(dir)) {
      const relativeName = prefix ? `${prefix}/${name}` : name;
      if (!safeRelativeName(relativeName)) throw new Failure('Source contains an unsafe filename');
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
        throw new Failure('Source contains a link or special file');
      if (info.isFile() && info.size >= maxSize) throw new Failure('Source file is 8 GiB or larger');
      items.push({ name: relativeName, full, directory: info.isDirectory(), executable: Boolean(info.mode & 0o100), size: info.size });
      if (info.isDirectory()) visit(full, relativeName);
    }
  }
  visit(root);
  items.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const fd = openSync(archive, 'wx', 0o644);
  const hash = createHash('sha256');
  let index = 0;
  const write = bytes => {
    hash.update(bytes);
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
  };
  try {
    for (const item of items) {
      const tarPath = item.name + (item.directory ? '/' : '');
      const needsPax = Buffer.byteLength(tarPath) > 100 || /[^\x20-\x7e]/.test(tarPath);
      const fallback = needsPax ? `PaxPath/${String(index).padStart(8, '0')}` : tarPath;
      if (needsPax) {
        const body = paxRecord('path', tarPath);
        write(header(`PaxHeaders/${String(index).padStart(8, '0')}`, 'x', body.length, 0o644));
        write(body);
        if (padLength(body.length)) write(Buffer.alloc(padLength(body.length)));
      }
      const size = item.directory ? 0 : item.size;
      write(header(fallback, item.directory ? '5' : '0', size,
        item.directory || item.executable ? 0o755 : 0o644));
      if (!item.directory) {
        const file = openSync(item.full, 'r');
        const before = fstatSync(file);
        if (!before.isFile() || before.size !== item.size) { closeSync(file); throw new Failure('Source file changed while packing'); }
        let remaining = item.size;
        const buffer = Buffer.allocUnsafe(128 * 1024);
        while (remaining) {
          const count = readSync(file, buffer, 0, Math.min(buffer.length, remaining), null);
          if (!count) { closeSync(file); throw new Failure('Source file changed while packing'); }
          write(buffer.subarray(0, count));
          remaining -= count;
        }
        const after = fstatSync(file);
        closeSync(file);
        if (after.size !== before.size) throw new Failure('Source file changed while packing');
        if (padLength(item.size)) write(Buffer.alloc(padLength(item.size)));
      }
      index++;
    }
    write(Buffer.alloc(blockSize * 2));
  } catch (error) {
    rmSync(archive, { force: true });
    throw error;
  } finally { closeSync(fd); }
  const digest = hash.digest('hex');
  output('archive', resolve(archive));
  output('sha256', digest);
  console.log(`sha256=${digest}`);
});
