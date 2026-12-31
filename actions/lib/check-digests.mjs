import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { Failure, decodeUtf8, digestFile, input, inputPath, output, safeRelativeName, walkFiles, runMain } from './common.mjs';

runMain(() => {
  const directory = inputPath(input('directory'));
  const listPath = inputPath(input('list'));
  if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new Failure('Directory is missing');
  if (!existsSync(listPath) || !lstatSync(listPath).isFile()) throw new Failure('Digest list is missing');
  const listDigest = digestFile(listPath);
  const expectedDigest = process.env.INPUT_LIST_SHA256;
  const problems = [];
  if (expectedDigest && (!/^[0-9a-f]{64}$/.test(expectedDigest) || expectedDigest !== listDigest))
    problems.push({ name: 'digest list', kind: 'list digest mismatch' });
  const expected = new Map();
  let text;
  try { text = decodeUtf8(readFileSync(listPath), 'Invalid UTF-8'); }
  catch { text = null; problems.push({ name: 'digest list', kind: 'invalid UTF-8' }); }
  if (text !== null) {
    const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
    if (text === '') problems.push({ name: 'digest list', kind: 'empty list' });
    for (const [index, row] of lines.entries()) {
      const match = /^([0-9a-f]{64})  (.*)$/.exec(row);
      if (!match || !safeRelativeName(match[2])) {
        problems.push({ name: `digest list line ${index + 1}`, kind: 'malformed entry' });
        continue;
      }
      if (expected.has(match[2])) problems.push({ name: match[2], kind: 'duplicate name' });
      else expected.set(match[2], match[1]);
    }
  }
  const actual = walkFiles(directory);
  problems.push(...actual.problems);
  const relativeList = relative(resolve(directory), resolve(listPath)).replaceAll('\\', '/');
  if (relativeList && safeRelativeName(relativeList)) actual.files.delete(relativeList);
  for (const [name, full] of actual.files) {
    if (!expected.has(name)) problems.push({ name, kind: 'extra file' });
    else if (digestFile(full) !== expected.get(name)) problems.push({ name, kind: 'changed file' });
  }
  for (const name of expected.keys()) if (!actual.files.has(name)) problems.push({ name, kind: 'missing file' });
  if (problems.length) {
    for (const problem of problems) console.error(`Problem: ${problem.name}: ${problem.kind}`);
    throw new Failure('Digest check failed');
  }
  output('sha256', listDigest);
  console.log(`${expected.size} files match, list sha256=${listDigest}`);
});
