import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Failure, digestFile, input, inputPath, output, safeName, runMain } from './common.mjs';

runMain(() => {
  const rawDirectory = process.env.INPUT_DIRECTORY;
  const directory = rawDirectory ? inputPath(rawDirectory) : '';
  const privateDirectory = directory && dirname(directory) === resolve(tmpdir()) && basename(directory).startsWith('action-fetch-');
  let archive;
  let targetCreated = false;
  try {
    if (!privateDirectory) throw new Failure('Download directory is not private');
    archive = inputPath(input('archive'));
    const expected = input('sha256');
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Failure('SHA-256 is invalid');
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new Failure('Download directory is missing');
    const names = readdirSync(directory);
    if (!names.length) throw new Failure('No archive arrived in time');
    if (names.length !== 1 || !safeName(names[0])) throw new Failure('Expected exactly one regular file');
    const source = join(directory, names[0]);
    if (!lstatSync(source).isFile()) throw new Failure('Expected exactly one regular file');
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
    console.log(`sha256=${actual}`);
  } catch (error) {
    if (targetCreated && archive) rmSync(archive, { force: true });
    throw error;
  } finally { if (privateDirectory) rmSync(directory, { recursive: true, force: true }); }
});
