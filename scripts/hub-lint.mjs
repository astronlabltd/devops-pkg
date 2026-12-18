#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const approved = new Set([
  'actions/checkout', 'actions/download-artifact', 'actions/setup-node', 'actions/upload-artifact',
  'astronlabltd/devops-pkg'
]);

function* workflows(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) yield* workflows(file);
    else if (/\.ya?ml$/.test(file)) yield file;
  }
}

// Workflows use block-style mappings. Keep run blocks together and reject
// ambiguous shorthand instead of trying to interpret arbitrary YAML.
export function fields(text) {
  const lines = text.split(/\r?\n/);
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(#|$)/.test(lines[i])) continue;
    const match = /^( *(?:- +)?)["']?([\w-]+)["']?\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) throw Error('Unsupported YAML at line ' + (i + 1));
    const [, prefix, key, raw] = match;
    const number = i + 1;
    let value = raw.replace(/\s+#.*$/, '').trim();
    const block = /^[|>][-+]?$/.test(value);
    if (block) {
      const body = [];
      while (i + 1 < lines.length && (!lines[i+1].trim() || lines[i+1].search(/\S/) > prefix.length))
        body.push(lines[++i]);
      const indent = body.find(line => line.trim())?.search(/\S/) ?? 0;
      value = body.map(line => line.slice(indent)).join(raw.startsWith('>') ? ' ' : '\n').trimEnd();
    } else {
      if (/^[{&*!]|^\[(?!$)/.test(value) && !['on', 'needs'].includes(key))
        throw Error('Use block YAML at line ' + number);
      value = value.replace(/^(['"])(.*)\1$/, '$2');
    }
    result.push({ key, value, raw, number, indent: prefix.length, block });
  }
  return result;
}

// Keep the release shell vocabulary small. In particular, a command with
// additional arguments, redirections, or a second command must be reviewed.
const shellCommands = new Set([
  '[[ "$ARTIFACT" =~ ^build-[0-9]+-[0-9]+$ ]] || exit 1',
  '[[ "$STAGE" == staging || "$STAGE" == production ]] || exit 1',
  'cd "$RUNNER_TEMP/delivery"',
  'ln -s /dev/null tool.log',
  'export HOME="$PWD" WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$PWD/tool.log"',
  'umask 077',
  `python3 -I -c 'import os,base64; os.write(1,base64.b64decode(os.environ["ANDROID_KEYSTORE_B64"]))' > keystore 2>/dev/null || exit 1`,
  'java Sign.java >/dev/null 2>&1 || { printf \'AAB signing or verification failed\\n\' >&2; exit 1; }',
  'jarsigner -verify signed.aab >/dev/null 2>&1',
  'rm -f -- "$RUNNER_TEMP/delivery/keystore"',
  'rm -rf -- "$RUNNER_TEMP/delivery"',
  'exit 1', '}'
]);

function checkRun(script, shell, reject) {
  if (/\$\{\{|\$\(|`/.test(script)) reject('dynamic release command');
  if (shell === 'python3 -I {0}') {
    if (/\b(?:exec|eval|compile|subprocess|__import__|importlib|runpy|os\.(?:system|popen|exec\w*))\b/.test(script))
      reject('caller code execution');
    return;
  }
  if (shell && shell !== 'bash') reject('unsupported release shell');
  // Only the hub's inline signing source can run through Java.
  const bash = script.replace(/^cat > Sign\.java <<'JAVA'\n([\s\S]*?)\nJAVA$/gm, (_, source) =>
    /ProcessBuilder|getRuntime|ClassLoader|\.exec\(/.test(source) ? 'unsafe Java' : '');
  for (const line of bash.split('\n')) {
    const command = line.trim();
    if (!command || command.startsWith('#') || shellCommands.has(command)) continue;
    if (/^: "\$\{([A-Z0-9_]+):\?Missing \1\}"$/.test(command)) continue;
    if (/^(?:unset [A-Z0-9_ ]+|printf '[^']+' >&2)$/.test(command)) continue;
    if (/\b(?:npm|pnpm)\s+(?:install|ci|i)\b/.test(command)) {
      if (!/^npm install --ignore-scripts --no-audit --no-fund --no-save wrangler@\d+\.\d+\.\d+$/.test(command))
        reject('require hub-pinned npm install with --ignore-scripts');
    } else if (/\bwrangler\b/.test(command)) {
      if (command !== 'node_modules/.bin/wrangler deploy --no-bundle --config wrangler.json --env "$STAGE" >/dev/null 2>&1 || {')
        reject('require wrangler deploy --no-bundle with hub config');
    } else reject('unapproved release command or caller path');
  }
}

export function lintFile(file, text) {
  const errors = [];
  const build = /^build\.ya?ml$/.test(basename(file));
  const release = /^release\.ya?ml$/.test(basename(file));
  let shell = '', permissions = -1;
  try {
    for (const { key, value, raw, number, indent, block } of fields(text)) {
      const reject = reason => errors.push(file + ':' + number + ': ' + reason);
      if (indent <= permissions) permissions = -1;
      if (build && key === 'permissions') {
        permissions = indent;
        if (value) reject('use explicit contents: read');
      }
      if (build && (key === 'id-token' || (indent > permissions && permissions >= 0 && (key !== 'contents' || value !== 'read'))))
        reject('only contents: read allowed in build');
      if (build && (key === 'secrets' || /\bsecrets\s*[.[]/i.test(value))) reject('build may not access secrets');
      if (key === 'uses') {
        const [path, ref, ...rest] = value.split('@');
        const action = path.split('/').slice(0, 2).join('/');
        if (release && !['actions/upload-artifact', 'actions/download-artifact', 'actions/setup-node'].includes(path))
          reject('no checkout or other release actions');
        if (!/^\.\/\.github\/workflows\/(?:build|release)\.yml$/.test(path)) {
          if (!approved.has(action)) reject('action is not allowlisted');
          if (rest.length || !/^[0-9a-f]{40}$/.test(ref) || block || !/\s+#\s*v\d/.test(raw))
            reject('pin action by SHA with version comment');
        }
      }
      if (!release) continue;
      if (key === 'runs-on' && value !== 'ubuntu-24.04') reject('release requires ubuntu-24.04');
      if (['container', 'services', 'working-directory'].includes(key)) reject('unsupported release execution context');
      if (key === 'shell') {
        if (!['bash', 'python3 -I {0}'].includes(value)) reject('unsupported release shell');
        shell = value;
      }
      if (key === 'run') {
        checkRun(value, shell, reject);
        shell = '';
      }
      if (key === 'DEPLOY_SCHEMA') {
        const schema = JSON.parse(readFileSync(new URL('../schemas/deploy.schema.json', import.meta.url)));
        if (JSON.stringify(schema) !== JSON.stringify(JSON.parse(value))) reject('embedded deploy schema drift');
      }
    }
  } catch (error) { errors.push(file + ': ' + error.message); }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const files = process.argv.length > 2 ? process.argv.slice(2) : [...workflows('.github')];
  const errors = files.flatMap(file => lintFile(file, readFileSync(file, 'utf8')));
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else console.log('Hub policy and action pins passed.');
}
