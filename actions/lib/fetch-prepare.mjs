import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Failure, artifactName, input, output, runMain } from './common.mjs';
import { fetchOptions } from './fetch-options.mjs';

runMain(() => {
  artifactName();
  const options = fetchOptions();
  if (!options.allowUnknown && !/^[0-9a-f]{64}$/.test(options.sha256)) throw new Failure('SHA-256 is invalid');
  const waitText = input('wait-seconds', '0');
  if (!/^\d+$/.test(waitText)) throw new Failure('wait-seconds must be a whole number from 0 through 21600');
  const wait = Number(waitText);
  if (!Number.isSafeInteger(wait) || wait > 21600)
    throw new Failure('wait-seconds must be a whole number from 0 through 21600');
  const pollText = input('poll-seconds', '');
  if (pollText && !/^\d+$/.test(pollText)) throw new Failure('poll-seconds must be a whole number from 5 through 3600');
  let poll = pollText ? Number(pollText) : Math.max(10, Math.ceil(wait / 29));
  if (pollText && (!Number.isSafeInteger(poll) || poll < 5 || poll > 3600))
    throw new Failure('poll-seconds must be a whole number from 5 through 3600');
  const looks = Math.ceil(wait / poll) + 1;
  if (looks > 30) throw new Failure(`Smallest allowed poll-seconds is ${Math.ceil(wait / 29)}`);
  if (!options.allowUnknown && existsSync(options.archive)) throw new Failure('Archive target already exists');
  const directory = mkdtempSync(join(tmpdir(), 'action-fetch-'));
  try {
    output('directory', resolve(directory));
    output('deadline', String(Date.now() + wait * 1000));
    output('poll', String(poll));
  }
  catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
});
