import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Failure, digestFile, inputPath, output, safeName, runMain } from './common.mjs';
import { fetchOptions } from './fetch-options.mjs';
import { unpackArchive } from './unpack.mjs';

runMain(async () => {
  const rawDirectory = process.env.INPUT_DIRECTORY;
  const directory = rawDirectory ? inputPath(rawDirectory) : '';
  const privateDirectory = directory && dirname(directory) === resolve(tmpdir()) && basename(directory).startsWith('action-fetch-');
  let archive;
  let targetCreated = false;
  let rollbackUnpacked;
  try {
    if (!privateDirectory) throw new Failure('Download directory is not private');
    const options = fetchOptions();
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new Failure('Download directory is missing');
    const names = readdirSync(directory);
    if (!names.length) throw new Failure('No archive arrived in time');
    if (names.length !== 1 || (!options.allowUnknown && !safeName(names[0])))
      throw new Failure('Expected exactly one regular file');
    const source = join(directory, names[0]);
    if (!lstatSync(source).isFile()) throw new Failure('Expected exactly one regular file');
    if (options.allowUnknown) {
      const unpacked = await unpackArchive(directory, options.directory, options.maxArchiveBytes, options.maxUnpackedBytes);
      rollbackUnpacked = unpacked.cleanup;
      output('archive', '');
      output('directory', options.directory);
      output('sha256', unpacked.sha256);
      console.log(`sha256=${unpacked.sha256}`);
      rollbackUnpacked = undefined;
      return;
    }
    archive = options.archive;
    const expected = options.sha256;
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Failure('SHA-256 is invalid');
    const actual = digestFile(source);
    if (actual !== expected) throw new Failure(`Archive digest mismatch: ${actual}`);
    if (existsSync(archive)) throw new Failure('Archive target already exists');
    mkdirSync(dirname(archive), { recursive: true });
    const inputFd = openSync(source, 'r');
    const copyHash = createHash('sha256');
    let outputFd;
    try {
      outputFd = openSync(archive, 'wx', 0o600);
      targetCreated = true;
      const buffer = Buffer.allocUnsafe(128 * 1024);
      while (true) {
        const count = readSync(inputFd, buffer, 0, buffer.length, null);
        if (!count) break;
        copyHash.update(buffer.subarray(0, count));
        let offset = 0;
        while (offset < count) offset += writeSync(outputFd, buffer, offset, count - offset);
      }
    } finally {
      closeSync(inputFd);
      if (outputFd !== undefined) closeSync(outputFd);
    }
    if (copyHash.digest('hex') !== expected) throw new Failure('Archive changed while copying');
    output('archive', archive);
    output('sha256', actual);
    console.log(`sha256=${actual}`);
  } catch (error) {
    rollbackUnpacked?.();
    if (targetCreated && archive) rmSync(archive, { force: true });
    throw error;
  } finally { if (privateDirectory) rmSync(directory, { recursive: true, force: true }); }
});
