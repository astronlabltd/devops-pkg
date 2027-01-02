import { closeSync, createReadStream, fchmodSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createInflateRaw } from 'node:zlib';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { Failure, safeRelativeName } from './common.mjs';

const badZip = 'Artifact is not a single stored archive';
const badTar = 'Archive is truncated or malformed';
const overArchive = 'Archive is larger than max-archive-bytes';
const overUnpacked = 'Unpacked files are larger than max-unpacked-bytes';
const conflict = 'Archive contains a duplicate or conflicting path';
const crcTable = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function readAt(fd, length, position, message = badZip) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, bytes, offset, length - offset, position + offset);
    if (!count) throw new Failure(message);
    offset += count;
  }
  return bytes;
}

function zipExtra(bytes) {
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 4 > bytes.length) throw new Failure(badZip);
    const id = bytes.readUInt16LE(offset), size = bytes.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + size > bytes.length || id === 1) throw new Failure(badZip);
    offset += size;
  }
}

function storedZip(fd, fileSize) {
  if (fileSize < 22) throw new Failure(badZip);
  const endOffset = fileSize - 22;
  const end = readAt(fd, 22, endOffset);
  if (end.readUInt32LE(0) !== 0x06054b50 || end.readUInt16LE(4) || end.readUInt16LE(6) ||
      end.readUInt16LE(8) !== 1 || end.readUInt16LE(10) !== 1 || end.readUInt16LE(20))
    throw new Failure(badZip);
  const centralSize = end.readUInt32LE(12), centralOffset = end.readUInt32LE(16);
  if (centralSize === 0xffffffff || centralOffset === 0xffffffff || centralOffset + centralSize !== endOffset)
    throw new Failure(badZip);
  const central = readAt(fd, 46, centralOffset);
  if (central.readUInt32LE(0) !== 0x02014b50) throw new Failure(badZip);
  const flags = central.readUInt16LE(8), method = central.readUInt16LE(10);
  const crc = central.readUInt32LE(16), compressedSize = central.readUInt32LE(20);
  const uncompressedSize = central.readUInt32LE(24), nameLength = central.readUInt16LE(28);
  const extraLength = central.readUInt16LE(30), commentLength = central.readUInt16LE(32);
  const disk = central.readUInt16LE(34), localOffset = central.readUInt32LE(42);
  if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff ||
      disk || commentLength || (flags & 0x2041) || !(flags & 8) || (method !== 0 && method !== 8) ||
      (method === 0 && compressedSize !== uncompressedSize) || (method === 8 && !compressedSize) ||
      centralSize !== 46 + nameLength + extraLength)
    throw new Failure(badZip);
  const centralTail = readAt(fd, nameLength + extraLength, centralOffset + 46);
  zipExtra(centralTail.subarray(nameLength));
  if (localOffset + 30 > centralOffset) throw new Failure(badZip);
  const local = readAt(fd, 30, localOffset);
  if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags ||
      local.readUInt16LE(8) !== method || local.readUInt32LE(14) ||
      local.readUInt32LE(18) || local.readUInt32LE(22)) throw new Failure(badZip);
  const localNameLength = local.readUInt16LE(26), localExtraLength = local.readUInt16LE(28);
  const localTail = readAt(fd, localNameLength + localExtraLength, localOffset + 30);
  zipExtra(localTail.subarray(localNameLength));
  const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
  const descriptorOffset = dataOffset + compressedSize;
  if (descriptorOffset > centralOffset) throw new Failure(badZip);
  const left = centralOffset - descriptorOffset;
  let descriptor;
  if (left === 16) {
    descriptor = readAt(fd, 16, descriptorOffset);
    if (descriptor.readUInt32LE(0) !== 0x08074b50) throw new Failure(badZip);
    descriptor = descriptor.subarray(4);
  } else if (left === 12) descriptor = readAt(fd, 12, descriptorOffset);
  else throw new Failure(badZip);
  if (descriptor.readUInt32LE(0) !== crc || descriptor.readUInt32LE(4) !== compressedSize ||
      descriptor.readUInt32LE(8) !== uncompressedSize) throw new Failure(badZip);
  return { dataOffset, compressedSize, uncompressedSize, method, crc };
}

function crcUpdate(crc, bytes) {
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc;
}

async function inflateZip(source, destination, maxArchiveBytes) {
  const sourceFd = openSync(source, 'r');
  const size = lstatSync(source).size;
  if (size > maxArchiveBytes) {
    closeSync(sourceFd);
    throw new Failure(overArchive);
  }
  let outputFd;
  try {
    const entry = storedZip(sourceFd, size);
    outputFd = openSync(destination, 'wx', 0o600);
    const hash = createHash('sha256');
    let length = 0, crc = 0xffffffff;
    const sink = new Writable({
      write(chunk, encoding, done) {
        if (length + chunk.length > maxArchiveBytes) return done(new Failure(overArchive));
        try {
          let offset = 0;
          while (offset < chunk.length) offset += writeSync(outputFd, chunk, offset, chunk.length - offset);
          length += chunk.length;
          crc = crcUpdate(crc, chunk);
          hash.update(chunk);
          done();
        } catch (error) { done(error); }
      }
    });
    const compressed = entry.compressedSize ? createReadStream(source, {
      start: entry.dataOffset,
      end: entry.dataOffset + entry.compressedSize - 1
    }) : null;
    const inflater = entry.method === 8 ? createInflateRaw() : null;
    try {
      if (compressed && inflater) await pipeline(compressed, inflater, sink);
      else if (compressed) await pipeline(compressed, sink);
    } catch (error) {
      if (String(error?.code).startsWith('Z_')) throw new Failure(badTar);
      throw error;
    }
    if (inflater && inflater.bytesWritten !== entry.compressedSize) throw new Failure(badZip);
    if (length !== entry.uncompressedSize || ((crc ^ 0xffffffff) >>> 0) !== entry.crc)
      throw new Failure(badTar);
    return hash.digest('hex');
  } finally {
    if (outputFd !== undefined) closeSync(outputFd);
    closeSync(sourceFd);
  }
}

function octal(bytes, start, length) {
  const field = bytes.subarray(start, start + length);
  if (field[0] & 0x80) throw new Failure('Archive contains an unsupported entry');
  const value = field.toString('ascii').replace(/^[\0 ]+|[\0 ]+$/g, '');
  if (!/^[0-7]+$/.test(value)) throw new Failure(badTar);
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) throw new Failure(badTar);
  return number;
}

function fieldText(header, start, length) {
  const bytes = header.subarray(start, start + length);
  const zero = bytes.indexOf(0);
  return bytes.subarray(0, zero < 0 ? bytes.length : zero);
}

function checkHeader(header) {
  for (const [start, length] of [[100, 8], [108, 8], [116, 8], [124, 12], [136, 12], [148, 8], [329, 8], [337, 8]]) {
    if (header[start] & 0x80) throw new Failure('Archive contains an unsupported entry');
  }
  let checksum = 0;
  for (let i = 0; i < header.length; i++) checksum += i >= 148 && i < 156 ? 32 : header[i];
  if (octal(header, 148, 8) !== checksum) throw new Failure(badTar);
  const posix = header.subarray(257, 263).equals(Buffer.from('ustar\0')) &&
    header.subarray(263, 265).equals(Buffer.from('00'));
  const gnu = header.subarray(257, 265).equals(Buffer.from('ustar  \0'));
  if (!posix && !gnu) throw new Failure(badTar);
  return { posix, mode: octal(header, 100, 8), size: octal(header, 124, 12), type: header[156] };
}

function paxPath(bytes) {
  let offset = 0, path;
  const seen = new Set();
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0) throw new Failure(badTar);
    const sizeText = bytes.subarray(offset, space).toString('ascii');
    if (!/^[1-9]\d*$/.test(sizeText)) throw new Failure(badTar);
    const size = Number(sizeText), end = offset + size;
    if (!Number.isSafeInteger(size) || end > bytes.length || end <= space + 1 || bytes[end - 1] !== 10)
      throw new Failure(badTar);
    const record = bytes.subarray(space + 1, end - 1);
    const equals = record.indexOf(61);
    if (equals < 1) throw new Failure(badTar);
    let key, value;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try { key = decoder.decode(record.subarray(0, equals)); }
    catch { throw new Failure(badTar); }
    try { value = decoder.decode(record.subarray(equals + 1)); }
    catch { throw new Failure(key === 'path' ? 'Archive contains an unsafe filename' : badTar); }
    if (!['path', 'mtime', 'atime', 'ctime'].includes(key) || seen.has(key))
      throw new Failure('Archive contains an unsupported entry');
    seen.add(key);
    if (key === 'path') path = value;
    offset = end;
  }
  if (offset !== bytes.length) throw new Failure(badTar);
  return { path };
}

function prepareTarget(target) {
  let info;
  try { info = lstatSync(target); }
  catch (error) { if (error?.code !== 'ENOENT') throw new Failure('Directory target is invalid'); }
  if (info && (!info.isDirectory() || readdirSync(target).length))
    throw new Failure('Directory target must be missing or an empty folder');
  // With recursive, mkdir returns the first folder it had to create.
  const created = info ? undefined : mkdirSync(target, { recursive: true });
  return () => {
    if (created) rmSync(created, { recursive: true, force: true });
    else for (const name of readdirSync(target)) rmSync(join(target, name), { recursive: true, force: true });
  };
}

function makeFolders(target, parts) {
  let full = target;
  for (const part of parts) {
    full = join(full, part);
    try { mkdirSync(full); }
    catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (!lstatSync(full).isDirectory()) throw new Failure(conflict);
    }
  }
}

function entryName(header, posix, pax, folder) {
  let name;
  if (pax !== undefined) name = pax;
  else {
    const rawName = fieldText(header, 0, 100);
    const rawPrefix = posix ? fieldText(header, 345, 155) : Buffer.alloc(0);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let leaf, prefix;
    try { leaf = decoder.decode(rawName); prefix = decoder.decode(rawPrefix); }
    catch { throw new Failure('Archive contains an unsafe filename'); }
    name = prefix ? `${prefix}/${leaf}` : leaf;
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) throw new Failure('Archive contains an absolute path');
  if (name.split('/').includes('..')) throw new Failure('Archive contains a path outside the target folder');
  if (folder && name.endsWith('/')) name = name.slice(0, -1);
  if (!safeRelativeName(name)) throw new Failure('Archive contains an unsafe filename');
  return name;
}

function writeFileEntry(fd, start, size, mode, relativeName, target, maxUnpackedBytes, unpacked) {
  if (unpacked.total + size > maxUnpackedBytes) throw new Failure(overUnpacked);
  const parts = relativeName.split('/');
  makeFolders(target, parts.slice(0, -1));
  const full = join(target, ...parts);
  let out;
  try {
    out = openSync(full, 'wx', mode & 0o100 ? 0o755 : 0o644);
    fchmodSync(out, mode & 0o100 ? 0o755 : 0o644);
    let offset = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (offset < size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), start + offset);
      if (!count) throw new Failure(badTar);
      if (unpacked.total + count > maxUnpackedBytes) throw new Failure(overUnpacked);
      let written = 0;
      while (written < count) written += writeSync(out, buffer, written, count - written);
      offset += count;
      unpacked.total += count;
    }
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Failure(conflict);
    throw error;
  } finally { if (out !== undefined) closeSync(out); }
}

function checkZeroTail(fd, size, offset) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  while (offset < size) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw new Failure(badTar);
    for (let i = 0; i < count; i++) if (buffer[i]) throw new Failure(badTar);
    offset += count;
  }
}

function unpackTar(tarPath, target, maxUnpackedBytes) {
  const fd = openSync(tarPath, 'r'), size = lstatSync(tarPath).size;
  let cleanup;
  try {
    cleanup = prepareTarget(target);
    let offset = 0, pax;
    const unpacked = { total: 0 };
    while (offset < size) {
      if (size - offset < 512) throw new Failure(badTar);
      const header = readAt(fd, 512, offset, badTar);
      if (header.every(byte => byte === 0)) {
        if (pax !== undefined) throw new Failure(badTar);
        const second = readAt(fd, 512, offset + 512, badTar);
        if (!second.every(byte => byte === 0)) throw new Failure(badTar);
        checkZeroTail(fd, size, offset + 1024);
        return cleanup;
      }
      const parsed = checkHeader(header);
      if (parsed.type === 49 || parsed.type === 50) throw new Failure('Archive contains a link');
      if (parsed.type !== 0 && parsed.type !== 48 && parsed.type !== 53 && parsed.type !== 120)
        throw new Failure('Archive contains an unsupported entry');
      const dataStart = offset + 512;
      const padded = Math.ceil(parsed.size / 512) * 512;
      if (dataStart + padded > size) throw new Failure(badTar);
      if (parsed.type === 120) {
        if (pax !== undefined) throw new Failure(badTar);
        if (parsed.size > 65536) throw new Failure('Archive contains an unsupported entry');
        const bytes = readAt(fd, parsed.size, dataStart, badTar);
        try { pax = paxPath(bytes); } catch (error) {
          if (error instanceof Failure) throw error;
          throw new Failure(badTar);
        }
      } else {
        const folder = parsed.type === 53;
        const name = entryName(header, parsed.posix, pax?.path, folder);
        pax = undefined;
        if (folder) {
          if (parsed.size) throw new Failure(badTar);
          makeFolders(target, name.split('/'));
        } else writeFileEntry(fd, dataStart, parsed.size, parsed.mode, name, target, maxUnpackedBytes, unpacked);
      }
      offset = dataStart + padded;
    }
    throw new Failure(badTar);
  } catch (error) {
    cleanup?.();
    throw error;
  } finally { closeSync(fd); }
}

export async function unpackArchive(privateDirectory, target, maxArchiveBytes, maxUnpackedBytes) {
  const entries = readdirSync(privateDirectory);
  if (entries.length !== 1) throw new Failure('Expected exactly one regular file');
  const source = join(privateDirectory, entries[0]);
  if (!lstatSync(source).isFile()) throw new Failure('Expected exactly one regular file');
  const tarPath = join(privateDirectory, `.action-fetch-${randomUUID()}.tar`);
  try {
    const sha256 = await inflateZip(source, tarPath, maxArchiveBytes);
    return { sha256, cleanup: unpackTar(tarPath, target, maxUnpackedBytes) };
  } catch (error) {
    rmSync(tarPath, { force: true });
    throw error;
  }
}
