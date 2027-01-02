import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { Failure, input, inputPath, output, runMain } from './common.mjs';

runMain(async () => {
  const directory = inputPath(input('directory'));
  const deadlineText = input('deadline');
  const pollText = input('poll');
  if (!/^\d+$/.test(deadlineText) || !/^\d+$/.test(pollText)) throw new Failure('Wait settings are invalid');
  const deadline = Number(deadlineText), poll = Number(pollText);
  if (!Number.isSafeInteger(deadline) || !Number.isSafeInteger(poll) || poll < 1)
    throw new Failure('Wait settings are invalid');
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new Failure('Download directory is missing');
  if (readdirSync(directory).length || Date.now() >= deadline) {
    output('look', 'false');
    return;
  }
  await new Promise(resolve => setTimeout(resolve, Math.min(poll * 1000, deadline - Date.now())));
  console.log('waiting');
  output('look', 'true');
});
