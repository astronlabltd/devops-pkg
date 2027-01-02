import { closeSync, existsSync, openSync, readFileSync, writeSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { Failure, checkPathText, input, inputPath, output, readChunks, runMain } from './common.mjs';

runMain(async () => {
  const programInput = input('program');
  checkPathText(programInput);
  const argsFile = process.env.INPUT_ARGS_FILE;
  const workingDirectory = inputPath(input('working-directory', '.'));
  const timeoutText = input('timeout-seconds');
  const outputPath = inputPath(input('output-file'));
  const show = input('show-output', 'false');
  const allowFailure = input('allow-failure', 'false');
  if (!/^[1-9][0-9]*$/.test(timeoutText) || Number(timeoutText) > 21600)
    throw new Failure('timeout-seconds must be an integer from 1 through 21600');
  if (!['true', 'false'].includes(show) || !['true', 'false'].includes(allowFailure))
    throw new Failure('Boolean inputs must be true or false');
  let args = [];
  if (argsFile) {
    try {
      const parsed = JSON.parse(readFileSync(inputPath(argsFile), 'utf8'));
      if (!Array.isArray(parsed) || parsed.some(value => typeof value !== 'string')) throw new Error();
      args = parsed;
    } catch { throw new Failure('args-file must contain a JSON array of strings'); }
  }
  if (!existsSync(workingDirectory)) throw new Failure('Working directory is missing');
  let fd;
  try { fd = openSync(outputPath, 'wx', 0o600); }
  catch { throw new Failure('Output file already exists or cannot be created'); }
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('INPUT_') || ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'].includes(key))
      delete childEnv[key];
  }
  const program = programInput.includes('/') ? resolve(process.env.GITHUB_WORKSPACE || process.cwd(), programInput) : programInput;
  let status = 127;
  let timedOut = false;
  let startFailed = false;
  try {
    const child = spawn(program, args, {
      cwd: workingDirectory, env: childEnv, detached: true,
      stdio: ['ignore', fd, fd], windowsHide: true
    });
    const result = await new Promise(resolveResult => {
      let finished = false;
      let killTimer;
      const end = (code, signal, failed) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        if (failed) resolveResult({ code: 127, failed: true });
        else if (timedOut) resolveResult({ code: 124 });
        else if (code !== null) resolveResult({ code });
        else resolveResult({ code: 128 + (osConstants.signals[signal] || 0) });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGTERM'); } catch {}
        killTimer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000);
      }, Number(timeoutText) * 1000);
      child.once('error', () => end(null, null, true));
      child.once('close', (code, signal) => end(code, signal, false));
    });
    status = result.code;
    startFailed = Boolean(result.failed);
  } finally { closeSync(fd); }
  output('exit-status', String(status));
  output('timed-out', String(timedOut));
  output('output-file', resolve(outputPath));
  if (show === 'true') {
    const marker = randomBytes(16).toString('hex');
    const print = bytes => {
      for (let offset = 0; offset < bytes.length;) {
        try { offset += writeSync(1, bytes, offset); }
        catch (error) { if (error.code !== 'EAGAIN') throw error; }
      }
    };
    print(Buffer.from(`::stop-commands::${marker}\n`));
    readChunks(outputPath, print);
    print(Buffer.from(`\n::${marker}::\n`));
  }
  console.log(`exit-status=${status} timed-out=${timedOut}`);
  if (startFailed) throw new Failure('Program failed to start');
  if (status !== 0 && allowFailure !== 'true') throw new Failure(`Program failed with status ${status}`);
});
