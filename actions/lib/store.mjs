import { existsSync, lstatSync } from 'node:fs';
import { Failure, artifactName, digestFile, input, inputPath, output, runMain } from './common.mjs';

runMain(() => {
  artifactName();
  const archive = inputPath(input('archive'));
  const expected = input('sha256');
  if (!/^[1-9][0-9]?$/.test(input('retention-days', '1'))) throw new Failure('retention-days must be 1 through 99');
  // The upload step reads its path as a glob pattern.
  if (/[*?[\]{}!]/.test(archive)) throw new Failure('Archive path contains a pattern character');
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Failure('SHA-256 is invalid');
  if (!existsSync(archive) || !lstatSync(archive).isFile()) throw new Failure('Archive is missing');
  const actual = digestFile(archive);
  if (actual !== expected) throw new Failure(`Archive digest mismatch: ${actual}`);
  output('archive', archive);
  console.log(`sha256=${actual}`);
});
