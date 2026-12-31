import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Failure, artifactName, input, inputPath, output, runMain } from './common.mjs';

runMain(() => {
  artifactName();
  const archive = inputPath(input('archive'));
  input('sha256');
  if (existsSync(archive)) throw new Failure('Archive target already exists');
  const directory = mkdtempSync(join(tmpdir(), 'action-fetch-'));
  try { output('directory', resolve(directory)); }
  catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
});
