import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { runAction, workspace as newWorkspace } from './actions-harness.mjs';

const roots = [];
const workspace = () => { const root = newWorkspace(); roots.push(root); return root; };
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipEntry(bytes, name = 'archive.tar', declaredSize = bytes.length, method = 8, extra = Buffer.alloc(0)) {
  const encodedName = Buffer.from(name);
  const compressed = Buffer.concat([method === 8 ? deflateRawSync(bytes) : bytes, extra]), crc = crc32(bytes);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 6);
  local.writeUInt16LE(method, 8); local.writeUInt16LE(encodedName.length, 26);
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(compressed.length, 8); descriptor.writeUInt32LE(declaredSize, 12);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(declaredSize, 24);
  central.writeUInt16LE(encodedName.length, 28);
  const centralOffset = local.length + encodedName.length + compressed.length + descriptor.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + encodedName.length, 12); end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, encodedName, compressed, descriptor, central, encodedName, end]);
}

function zipArchive(contents) {
  const entries = contents.map(({ bytes, name }) => zipEntry(bytes, name));
  const locals = [], centrals = [];
  let offset = 0;
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const localLength = 30 + Buffer.byteLength(contents[i].name) + deflateRawSync(contents[i].bytes).length + 16;
    const central = item.subarray(item.length - 22 - 46 - Buffer.byteLength(contents[i].name), item.length - 22);
    const copy = Buffer.from(central);
    copy.writeUInt32LE(offset, 42);
    centrals.push(copy, Buffer.from(contents[i].name));
    locals.push(item.subarray(0, item.length - 22 - 46 - Buffer.byteLength(contents[i].name)));
    offset += localLength;
  }
  const centralBytes = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, end]);
}

function octal(header, start, length, value) {
  Buffer.from(`${value.toString(8).padStart(length - 1, '0')}\0`).copy(header, start);
}

function tarHeader(name, { type = '0', mode = 0o644, size = 0, prefix = '', checksum = true } = {}) {
  const header = Buffer.alloc(512);
  Buffer.from(name).copy(header, 0, 0, 100);
  octal(header, 100, 8, mode); octal(header, 108, 8, 0); octal(header, 116, 8, 0);
  octal(header, 124, 12, size); octal(header, 136, 12, 0);
  header.fill(32, 148, 156); header[156] = type.charCodeAt(0);
  Buffer.from('ustar\0').copy(header, 257); Buffer.from('00').copy(header, 263);
  Buffer.from(prefix).copy(header, 345, 0, 155);
  if (checksum) {
    const sum = header.reduce((total, byte) => total + byte, 0);
    Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `).copy(header, 148);
  }
  return header;
}

function refreshChecksum(bytes) {
  const header = bytes.subarray(0, 512);
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  Buffer.from(`${sum.toString(8).padStart(6, '0')}\0 `).copy(header, 148);
}

function tarEntry(name, contents = Buffer.alloc(0), options = {}) {
  contents = Buffer.from(contents);
  const size = options.size ?? contents.length;
  const header = tarHeader(name, { ...options, size });
  return Buffer.concat([header, contents, Buffer.alloc(Math.ceil(size / 512) * 512 - contents.length)]);
}

function paxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 2;
  while (true) {
    const record = `${length} ${body}`;
    const actual = Buffer.byteLength(record);
    if (actual === length) return Buffer.from(record);
    length = actual;
  }
}

function tar(entries, { end = true, trailing = Buffer.alloc(0) } = {}) {
  return Buffer.concat([...entries, ...(end ? [Buffer.alloc(1024)] : []), trailing]);
}

function fixture(stored, inputs = {}, setup = () => {}, runOptions = {}) {
  const root = workspace(), target = join(root, 'restored'), outside = join(root, 'outside');
  const name = 'bundle';
  const artifacts = new Map([[name, { name, filename: 'stored.bin', bytes: Buffer.from('unused'), stored }]]);
  setup({ root, target, outside });
  const result = runAction('fetch', {
    name, 'allow-unknown-sha256': 'true', directory: 'restored',
    'max-archive-bytes': '1048576', 'max-unpacked-bytes': '1048576', ...inputs
  }, { workspace: root, artifacts, ...runOptions });
  return { root, target, outside, result };
}

function refusal(caseData, message, before = { kind: 'absent' }) {
  const { root, target, outside, result } = caseData;
  const errors = result.results.map(row => row.stderr).filter(Boolean).join(' | ');
  assert.equal(result.status, 1, errors);
  assert.ok(result.results.some(row => row.stderr.includes(message)), errors);
  assert.equal(result.outputs.sha256, '');
  assert.equal(result.outputs.archive, '');
  if (before.kind === 'absent') assert.equal(existsSync(target), false);
  if (before.kind === 'empty') assert.deepEqual(readdirSync(target), []);
  if (before.kind === 'directory') assert.deepEqual(readdirSync(target), before.names);
  if (before.kind === 'file') assert.equal(readFileSync(target, 'utf8'), before.content);
  if (before.kind === 'link') {
    assert.equal(lstatSync(target).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(outside), []);
  }
  assert.equal(existsSync(outside), before.kind === 'link');
  assert.equal(existsSync(join(root, 'x')), false);
  const privateDirectory = result.steps.prepare?.directory;
  if (privateDirectory) assert.equal(existsSync(privateDirectory), false);
}

function noDownloadFailure(root, result) {
  assert.equal(result.status, 1);
  assert.equal(result.downloads.length, 0);
  assert.equal(result.outputs.sha256, '');
  for (const name of ['restored', '1', 'out.tar', 'other.tar', 'outside'])
    assert.equal(existsSync(join(root, name)), false);
  const privateDirectory = result.steps.prepare?.directory;
  if (privateDirectory) assert.equal(existsSync(privateDirectory), false);
}

test('unknown-digest fetch round-trips a pack archive and reports its digest', () => {
  const root = workspace(), source = join(root, 'source');
  const longName = `${'long-'.repeat(24)}-résumé-雪.txt`;
  mkdirSync(join(source, 'empty'), { recursive: true });
  mkdirSync(join(source, 'deep'), { recursive: true });
  writeFileSync(join(source, longName), 'long name\n');
  writeFileSync(join(source, 'deep', 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(source, 'deep', 'run.sh'), 0o755);
  const packed = runAction('pack', { directory: source, archive: 'tmp/packed.tar' }, { workspace: root });
  assert.equal(packed.status, 0);
  const artifacts = new Map();
  const stored = runAction('store', {
    name: 'bundle', archive: packed.outputs.archive, sha256: packed.outputs.sha256
  }, { workspace: root, artifacts });
  assert.equal(stored.status, 0);
  const target = join(root, 'restored');
  const fetched = runAction('fetch', {
    name: 'bundle', 'allow-unknown-sha256': 'true', directory: 'restored',
    'max-archive-bytes': '1048576', 'max-unpacked-bytes': '1048576'
  }, { workspace: root, artifacts });
  assert.equal(fetched.status, 0, fetched.results.map(row => row.stderr).filter(Boolean).join(' | '));
  assert.equal(fetched.outputs.archive, '');
  assert.equal(fetched.outputs.directory, target);
  assert.equal(fetched.outputs.sha256, packed.outputs.sha256);
  assert.ok(fetched.results.some(row => row.stdout.includes(`sha256=${packed.outputs.sha256}`)));
  assert.equal(readFileSync(join(target, longName), 'utf8'), 'long name\n');
  assert.equal(existsSync(join(target, 'empty')), true);
  assert.equal(lstatSync(join(target, 'deep', 'run.sh')).mode & 0o777, 0o755);
  const legacy = runAction('fetch', {
    name: 'bundle', sha256: packed.outputs.sha256, archive: 'legacy.tar'
  }, { workspace: root, artifacts });
  assert.equal(legacy.status, 0);
  assert.equal(legacy.outputs.sha256, packed.outputs.sha256);
});

test('unknown-digest fetch finds an artifact on a later look and times out cleanly', () => {
  const root = workspace(), payload = tar([tarEntry('file', 'later')]);
  const name = 'bundle', artifacts = new Map();
  const later = runAction('fetch', {
    name, 'allow-unknown-sha256': 'true', directory: 'restored',
    'max-archive-bytes': '1048576', 'max-unpacked-bytes': '1048576',
    'wait-seconds': '10', 'poll-seconds': '5'
  }, { workspace: root, artifacts, onDownload(count) {
    if (count === 1) artifacts.set(name, { name, filename: 'stored.bin', bytes: payload });
  } });
  assert.equal(later.status, 0, later.results.map(row => row.stderr).filter(Boolean).join(' | '));
  assert.equal(readFileSync(join(root, 'restored', 'file'), 'utf8'), 'later');
  const timeoutRoot = workspace(), timeout = runAction('fetch', {
    name, 'allow-unknown-sha256': 'true', directory: 'restored',
    'max-archive-bytes': '1048576', 'max-unpacked-bytes': '1048576'
  }, { workspace: timeoutRoot, artifacts: new Map() });
  assert.equal(timeout.status, 1);
  assert.ok(timeout.results.some(row => row.stderr.includes('No archive arrived in time')));
  assert.equal(timeout.outputs.sha256, '');
  assert.equal(existsSync(join(timeoutRoot, 'restored')), false);
  assert.equal(existsSync(timeout.steps.prepare?.directory || join(timeoutRoot, 'missing')), false);
});

test('unknown-digest fetch refuses links and link-following entries', () => {
  const linkTypes = ['1', '2'];
  for (const type of linkTypes) {
    const data = fixture(zipEntry(tar([tarEntry('ignored', '', { type }), tarEntry('child/file', 'bad')])));
    refusal(data, 'Archive contains a link');
  }
  const throughLink = tar([tarEntry('folder', '', { type: '2' }), tarEntry('folder/child', 'bad')]);
  refusal(fixture(zipEntry(throughLink)), 'Archive contains a link');
});

test('unknown-digest fetch refuses absolute, traversal, and unsafe names', () => {
  const slash = String.fromCharCode(47), dotdot = String.fromCharCode(46).repeat(2);
  const paths = [
    { archive: tar([tarEntry(`${slash}outside`, 'bad')]), message: 'Archive contains an absolute path' },
    { archive: tar([tarEntry(`${dotdot}/x`, 'bad')]), message: 'Archive contains a path outside the target folder' },
    { archive: tar([tarEntry(`a/${dotdot}/${dotdot}/x`, 'bad')]), message: 'Archive contains a path outside the target folder' },
    { archive: tar([tarEntry('x', 'bad', { prefix: dotdot })]), message: 'Archive contains a path outside the target folder' },
    { archive: tar([tarEntry('ignored', 'bad'), tarEntry('ignored', '')]), message: 'Archive contains a duplicate or conflicting path' },
    { archive: tar([tarEntry('node', 'file'), tarEntry('node/child', 'bad')]), message: 'Archive contains a duplicate or conflicting path' }
  ];
  for (const item of paths) refusal(fixture(zipEntry(item.archive)), item.message);
  const paxAbsolute = tar([tarEntry('meta', paxRecord('path', `${slash}outside`), { type: 'x' }), tarEntry('ignored', 'bad')]);
  refusal(fixture(zipEntry(paxAbsolute)), 'Archive contains an absolute path');
  const paxTraversal = tar([tarEntry('meta', paxRecord('path', `${dotdot}/x`), { type: 'x' }), tarEntry('ignored', 'bad')]);
  refusal(fixture(zipEntry(paxTraversal)), 'Archive contains a path outside the target folder');
  const paxDotdot = tar([tarEntry('meta', paxRecord('path', dotdot), { type: 'x' }), tarEntry('ignored', 'bad')]);
  refusal(fixture(zipEntry(paxDotdot)), 'Archive contains a path outside the target folder');
  const invalidUtf8 = tar([tarEntry(Buffer.from([0xff]), 'bad')]);
  refusal(fixture(zipEntry(invalidUtf8)), 'Archive contains an unsafe filename');
  const unsupportedPax = tar([tarEntry('meta', paxRecord('comment', 'bad'), { type: 'x' }), tarEntry('ignored', '')]);
  refusal(fixture(zipEntry(unsupportedPax)), 'Archive contains an unsupported entry');
});

test('unknown-digest fetch preserves occupied targets and rechecks before finishing', () => {
  const valid = zipEntry(tar([tarEntry('file', 'content')]));
  const nonempty = fixture(valid, {}, ({ target }) => {
    mkdirSync(target); writeFileSync(join(target, 'keep'), 'same');
  });
  refusal(nonempty, 'Directory target must be missing or an empty folder', { kind: 'directory', names: ['keep'] });
  assert.equal(readFileSync(join(nonempty.target, 'keep'), 'utf8'), 'same');
  const link = fixture(valid, {}, ({ target, outside }) => { mkdirSync(outside); symlinkSync(outside, target); });
  refusal(link, 'Directory target must be missing or an empty folder', { kind: 'link' });
  const file = fixture(valid, {}, ({ target }) => writeFileSync(target, 'keep'));
  refusal(file, 'Directory target must be missing or an empty folder', { kind: 'file', content: 'keep' });
  let changedRoot;
  const changed = fixture(valid, {}, ({ root }) => { changedRoot = root; }, { onDownload(count) {
    if (count === 1) { mkdirSync(join(changedRoot, 'restored')); writeFileSync(join(changedRoot, 'restored', 'keep'), 'same'); }
  } });
  refusal(changed, 'Directory target must be missing or an empty folder', { kind: 'directory', names: ['keep'] });
  const empty = fixture(valid, {}, ({ target }) => mkdirSync(target));
  assert.equal(empty.result.status, 0, empty.result.results.map(row => row.stderr).filter(Boolean).join(' | '));
});

test('unknown-digest fetch rejects unsupported and malformed tar archives', () => {
  const types = ['3', '6', 'g', 'L'];
  for (const type of types) refusal(fixture(zipEntry(tar([tarEntry('entry', '', { type })]))), 'Archive contains an unsupported entry');
  const badChecksum = tarEntry('entry', 'x'); badChecksum[0] ^= 1;
  refusal(fixture(zipEntry(tar([badChecksum]))), 'Archive is truncated or malformed');
  const base256 = tarEntry('entry', 'x'); base256[100] = 0x80; refreshChecksum(base256);
  refusal(fixture(zipEntry(tar([base256]))), 'Archive contains an unsupported entry');
  const truncated = Buffer.concat([tarHeader('entry', { size: 8 }), Buffer.from('short')]);
  refusal(fixture(zipEntry(truncated)), 'Archive is truncated or malformed');
  refusal(fixture(zipEntry(tar([tarEntry('entry', 'x')], { end: false }))), 'Archive is truncated or malformed');
  refusal(fixture(zipEntry(tar([tarEntry('entry', 'x')], { trailing: Buffer.from([1]) }))), 'Archive is truncated or malformed');
});

test('unknown-digest fetch enforces archive and unpacked size limits', () => {
  const largeStored = zipEntry(tar([tarEntry('file', 'x')]));
  refusal(fixture(largeStored, { 'max-archive-bytes': String(largeStored.length - 1) }), 'Archive is larger than max-archive-bytes');
  const bomb = zipEntry(tar([tarEntry('file', 'x'.repeat(5000))]));
  refusal(fixture(bomb, { 'max-archive-bytes': '1024' }), 'Archive is larger than max-archive-bytes');
  const zeros = zipEntry(tar([tarEntry('zeros', Buffer.alloc(20 * 1024 ** 2))]));
  assert.ok(zeros.length < 100000);
  refusal(fixture(zeros), 'Archive is larger than max-archive-bytes');
  const bigFile = zipEntry(tar([tarEntry('file', '12345')]));
  refusal(fixture(bigFile, { 'max-unpacked-bytes': '4' }), 'Unpacked files are larger than max-unpacked-bytes');
  const sum = zipEntry(tar([tarEntry('a', '12'), tarEntry('b', '34')]));
  refusal(fixture(sum, { 'max-unpacked-bytes': '3' }), 'Unpacked files are larger than max-unpacked-bytes');
  const exactTar = tar([tarEntry('a', '12'), tarEntry('b', '34'), tarEntry('empty', '')]);
  const exact = fixture(zipEntry(exactTar, 'archive.tar', exactTar.length, 0), {
    'max-unpacked-bytes': '4'
  });
  assert.equal(exact.result.status, 0);
});

test('unknown-digest fetch keeps names that differ in case or refuses them', () => {
  const { target, result } = fixture(zipEntry(tar([tarEntry('Case', 'a'), tarEntry('case', 'b')])));
  // A case-insensitive disk cannot hold both, so nothing may be overwritten there.
  if (result.status === 0) assert.deepEqual(readdirSync(target).sort(), ['Case', 'case']);
  else assert.ok(result.results.some(row => row.stderr.includes('duplicate or conflicting path')) && !existsSync(target));
});

test('unknown-digest fetch creates missing parent folders and removes them after a failure', () => {
  const good = fixture(zipEntry(tar([tarEntry('file', 'x')])), { directory: 'a/b/c' });
  assert.equal(good.result.status, 0);
  assert.equal(readFileSync(join(good.root, 'a/b/c/file'), 'utf8'), 'x');
  const bad = fixture(zipEntry(tar([tarEntry('file', 'x'), tarEntry('link', '', { type: '2' })])), { directory: 'a/b/c' });
  refusal(bad, 'Archive contains a link');
  assert.equal(existsSync(join(bad.root, 'a')), false);
});

test('unknown-digest fetch rejects malformed stored ZIPs', () => {
  const validTar = tar([tarEntry('file', 'data')]);
  const hidden = zipEntry(validTar, 'archive.tar', validTar.length, 8, Buffer.from('hidden'));
  refusal(fixture(hidden), 'Artifact is not a single stored archive');
  const falseSize = zipEntry(validTar, 'archive.tar', validTar.length + 1);
  refusal(fixture(falseSize), 'Archive is truncated or malformed');
  refusal(fixture(zipArchive([{ name: 'one', bytes: validTar }, { name: 'two', bytes: validTar }])), 'Artifact is not a single stored archive');
  const comment = zipEntry(validTar);
  comment.writeUInt16LE(1, comment.length - 2);
  refusal(fixture(Buffer.concat([comment, Buffer.from('x')])), 'Artifact is not a single stored archive');
  refusal(fixture(Buffer.from('not a zip')), 'Artifact is not a single stored archive');
});

test('unknown-digest fetch validates mode inputs before download', () => {
  const name = 'bundle', artifacts = new Map([[name, { name, filename: 'stored.bin', bytes: Buffer.from('archive') }]]);
  for (const value of [String.fromCharCode(84) + 'rue', ['y', 'es'].join('')]) {
    const root = workspace();
    const result = runAction('fetch', { name, 'allow-unknown-sha256': value }, { workspace: root, artifacts });
    assert.equal(result.status, 1);
    assert.ok(result.results.some(row => row.stderr.includes('allow-unknown-sha256 must be true or false')));
    noDownloadFailure(root, result);
  }
  for (const [field, message] of [
    ['directory', 'Missing input directory'],
    ['max-archive-bytes', 'Missing input max-archive-bytes'],
    ['max-unpacked-bytes', 'Missing input max-unpacked-bytes']
  ]) {
    const inputs = { 'allow-unknown-sha256': 'true', directory: 'restored', 'max-archive-bytes': '10', 'max-unpacked-bytes': '10' };
    inputs[field] = '';
    const root = workspace(), result = runAction('fetch', { name, ...inputs }, { workspace: root, artifacts });
    assert.equal(result.status, 1);
    assert.ok(result.results.some(row => row.stderr.includes(message)));
    noDownloadFailure(root, result);
  }
  for (const field of ['directory', 'max-archive-bytes', 'max-unpacked-bytes']) {
    const root = workspace(), result = runAction('fetch', { name, [field]: '1' }, { workspace: root, artifacts });
    assert.equal(result.status, 1);
    assert.ok(result.results.some(row => row.stderr.includes('These inputs require allow-unknown-sha256')));
    noDownloadFailure(root, result);
  }
  const digest = runAction('fetch', { name, archive: 'out.tar' }, { workspace: workspace(), artifacts });
  assert.equal(digest.status, 1);
  assert.ok(digest.results.some(row => row.stderr.includes('Missing input sha256')));
  noDownloadFailure(digest.root, digest);
  const combined = fixture(zipEntry(tar([tarEntry('file', '')])), { sha256: '0'.repeat(64) });
  refusal(combined, 'sha256 and allow-unknown-sha256 cannot be combined');
  const archiveCombined = fixture(zipEntry(tar([tarEntry('file', '')])), { archive: 'other.tar' });
  refusal(archiveCombined, 'archive cannot be used with allow-unknown-sha256');
  for (const [field, value] of [['max-archive-bytes', '1.5'], ['max-unpacked-bytes', '0'], ['max-unpacked-bytes', '4294967295']]) {
    const invalid = fixture(zipEntry(tar([tarEntry('file', '')])), { [field]: value });
    refusal(invalid, `${field} must be a whole number from 1 through 4294967294`);
  }
});
