// Read only the regular files and local PAX records produced by build.yml.
// Archive paths are keys, never filesystem destinations.
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';

export async function openBuild(archive, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const digest = hash.digest('hex');
  if (expected !== digest || !readFileSync(archive + '.sha256').equals(Buffer.from(digest + '  build.tar\n')))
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
  try {
    const total = fstatSync(fd).size;
    function readAt(offset, size) {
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
        const header = readAt(offset, 512);
        offset += 512;
        if (header.equals(zero)) {
          requireSafe(!pending && readAt(offset, 512).equals(zero));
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
          pending = { path: paxPath(readAt(offset, size)) };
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

    const entries = indexTar();
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        closeSync(fd);
      }
    };
    return {
      files: new Map([...entries].map(([key, value]) => [key, { size: value.size }])),
      read(key, maxSize = Infinity) {
        const member = entries.get(key);
        if (!member) return undefined;
        if (member.size > maxSize) throw Error('Oversized tar entry');
        return readAt(member.offset, member.size);
      },
      async extract(key, absoluteDestination) {
        const member = entries.get(key);
        if (!member) throw Error('Missing ' + key);
        const source = member.size
          ? createReadStream(archive, { start: member.offset, end: member.offset + member.size - 1 })
          : [];
        await pipeline(source, createWriteStream(absoluteDestination, { flags: 'wx' }));
      },
      close
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
