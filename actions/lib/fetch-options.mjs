import { lstatSync, readdirSync } from 'node:fs';
import { Failure, input, inputPath } from './common.mjs';

function sizeLimit(name, value) {
  if (!/^\d+$/.test(value))
    throw new Failure(`${name} must be a whole number from 1 through 4294967294`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 4294967294)
    throw new Failure(`${name} must be a whole number from 1 through 4294967294`);
  return number;
}

function checkTarget(directory) {
  try {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || readdirSync(directory).length)
      throw new Failure('Directory target must be missing or an empty folder');
  } catch (error) {
    if (error instanceof Failure) throw error;
    if (error?.code !== 'ENOENT') throw new Failure('Directory target is invalid');
  }
}

export function fetchOptions() {
  const mode = process.env.INPUT_ALLOW_UNKNOWN_SHA256 ?? 'false';
  if (mode !== 'true' && mode !== 'false')
    throw new Failure('allow-unknown-sha256 must be true or false');
  const targetText = process.env.INPUT_TARGET_DIRECTORY || '';
  const archiveText = input('archive', '');
  const sha256 = input('sha256', '');
  const maxArchiveText = input('max-archive-bytes', '');
  const maxUnpackedText = input('max-unpacked-bytes', '');

  if (mode === 'false') {
    if (targetText || maxArchiveText || maxUnpackedText)
      throw new Failure('These inputs require allow-unknown-sha256');
    if (!sha256) throw new Failure('Missing input sha256');
    if (!archiveText) throw new Failure('Missing input archive');
    return { allowUnknown: false, archive: inputPath(archiveText), sha256 };
  }

  if (sha256) throw new Failure('sha256 and allow-unknown-sha256 cannot be combined');
  if (archiveText) throw new Failure('archive cannot be used with allow-unknown-sha256');
  if (!targetText) throw new Failure('Missing input directory');
  if (!maxArchiveText) throw new Failure('Missing input max-archive-bytes');
  if (!maxUnpackedText) throw new Failure('Missing input max-unpacked-bytes');

  const directory = inputPath(targetText);
  checkTarget(directory);
  return {
    allowUnknown: true,
    directory,
    maxArchiveBytes: sizeLimit('max-archive-bytes', maxArchiveText),
    maxUnpackedBytes: sizeLimit('max-unpacked-bytes', maxUnpackedText)
  };
}
