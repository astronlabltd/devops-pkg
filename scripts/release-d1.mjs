import { spawnSync } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import { appendFileSync, createReadStream, createWriteStream, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

// Only prepare EXPLAIN statements against an empty in-memory schema. Never run
// caller SQL here. Name resolution can fail after a successful syntax parse.
function additive(parser, sql, words) {
  const [verb, second] = words;
  const triggerWord = verb === 'CREATE' &&
    (second === 'TRIGGER' || (['TEMP', 'TEMPORARY'].includes(second) && words[2] === 'TRIGGER'));
  switch (triggerWord ? 'TRIGGER' : verb) {
    case 'CREATE':
      if (!['TABLE', 'INDEX', 'VIEW'].includes(second) &&
          !(second === 'UNIQUE' && words[2] === 'INDEX')) return false;
      break;
    case 'ALTER':
      if (second !== 'TABLE' || !words.includes('ADD') ||
          words.includes('RENAME') || words.includes('DROP')) return false;
      break;
    case 'DELETE':
    case 'UPDATE':
      if (!words.includes('WHERE')) return false;
      break;
    case 'INSERT':
      if (words.includes('UPDATE') || words.includes('REPLACE')) return false;
      break;
    case 'SELECT':
      break;
    case 'TRIGGER':
      // A trigger whose body only SELECTs (for example RAISE checks) changes
      // no stored data when created.
      if (!words.trigger || words.trigger.some((body) => body !== 'SELECT')) return false;
      break;
    default:
      return false;
  }
  try {
    parser.prepare('EXPLAIN ' + sql);
    return true;
  } catch (error) {
    return /^no such (?:table|column|index|function):/.test(error.message);
  }
}

export function isDestructive(sql) {
  if (sql.includes('\0')) return true;
  // Scan SQLite quoting and comments together so delimiters inside a string
  // cannot hide later statements. A subquery WHERE never qualifies outer DML.
  const token = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[:@$]?[\w$\u0080-\uffff]+|\s+|./gy;
  const parser = new DatabaseSync(':memory:');
  let depth = 0, start = 0, words = [], seen = false;
  try {
    for (const { 0: part, index } of sql.matchAll(token)) {
      if (part.startsWith('--') || part.startsWith('/*') || /^\s+$/.test(part)) continue;
      if (part === '/' && sql[index + 1] === '*') return true;
      if (part.length === 1 && "'\"`[".includes(part)) return true;
      if (part === ';') {
        if (depth) return true;
        if (words.trigger && words.at(-1) !== 'END') {
          words.push(';');
          continue;
        }
        if (words.length && !additive(parser, sql.slice(start, index), words)) return true;
        start = index + 1;
        words = [];
        continue;
      }
      seen = true;
      if (part === '(') depth++;
      if (part === ')' && --depth < 0) return true;
      if (!depth) {
        const word = /^[a-z]+$/i.test(part) ? part.toUpperCase() : '?';
        if (!words.trigger && word === 'BEGIN' && words[0] === 'CREATE' && words.includes('TRIGGER')) {
          words.trigger = [];
        } else if (words.trigger && ['BEGIN', ';'].includes(words.at(-1)) && word !== 'END') {
          words.trigger.push(word);
        }
        words.push(word);
      }
    }
    if (words.trigger && words.at(-1) !== 'END') return true;
    return !seen || depth !== 0 || (words.length > 0 && !additive(parser, sql.slice(start), words));
  } finally {
    parser.close();
  }
}

class Refusal extends Error {}

export function pendingFiles(output) {
  const lines = stripVTControlCharacters(output).trim().split(/\r?\n/).map(line => line.trim());
  const invalid = () => { throw new Refusal('Unrecognized D1 migration list. Refusing to apply.'); };
  const header = lines.indexOf('Migrations to be applied:');
  if (header === -1 && /^(?:✅\s*)?No migrations to apply!$/.test(lines.at(-1))) return [];
  const rows = lines.slice(header + 1);
  if (header === -1 || !/^┌─+┐$/.test(rows.shift()) || !/^│\s*Name\s*│$/.test(rows.shift()) ||
      !/^└─+┘$/.test(rows.pop()) || !rows.length || rows.length % 2) invalid();
  const files = new Set();
  for (let i = 0; i < rows.length; i += 2) {
    const file = /^│\s*([\w.-]+\.sql)\s*│$/.exec(rows[i + 1])?.[1];
    if (!/^├─+┤$/.test(rows[i]) || !file || files.has(file)) invalid();
    files.add(file);
  }
  return [...files];
}

function wrangler(args, capture = false) {
  const result = spawnSync('wrangler', [...args, '--config', 'wrangler.json', '--env', process.env.STAGE], {
    encoding: 'utf8', stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'],
    env: { ...process.env, HOME: process.cwd(), WRANGLER_SEND_METRICS: 'false', WRANGLER_WRITE_LOGS: 'false' }
  });
  if (result.error || result.status !== 0) {
    const count = args[1] === 'export' ? 2 : 3;
    throw new Refusal('Wrangler failed during ' + args.slice(0, count).join(' '));
  }
  return result.stdout;
}

function plan({ database_name: db, migrations_dir: dir }) {
  const files = pendingFiles(wrangler(['d1', 'migrations', 'list', db, '--remote'], true));
  const available = new Set(readdirSync(dir));
  let destructive = 0, unmarked = 0;
  for (const file of files) {
    if (!available.has(file)) throw new Refusal('Missing pending D1 migration in artifact.');
    const sql = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(join(dir, file)));
    if (isDestructive(sql)) {
      destructive++;
      if (!/^-- devops:destructive(?:\r?\n|$)/.test(sql)) unmarked++;
    }
  }
  return { db, pending: files.length, destructive, unmarked };
}

async function backup(db, key) {
  const { RUNNER_TEMP, BACKUP_BUCKET, GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
  const { bookmark } = JSON.parse(wrangler(['d1', 'time-travel', 'info', db, '--json'], true));
  if (typeof bookmark !== 'string' || !/^[\w-]{1,256}$/.test(bookmark))
    throw new Refusal('Invalid D1 bookmark.');
  const object = BACKUP_BUCKET + '/' + GITHUB_REPOSITORY + '/' + db + '/' +
    new Date().toISOString() + '-' + GITHUB_SHA + '.sql.enc';
  const dir = mkdtempSync(join(RUNNER_TEMP, 'd1-'));
  const plain = join(dir, 'backup.sql'), encrypted = plain + '.enc';
  try {
    wrangler(['d1', 'export', db, '--remote', '--output', plain]);
    if (!statSync(plain).size) throw new Refusal('Empty D1 export.');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    writeFileSync(encrypted, iv, { flag: 'wx', mode: 0o600 });
    await pipeline(createReadStream(plain), cipher, createWriteStream(encrypted, { flags: 'a' }));
    appendFileSync(encrypted, cipher.getAuthTag());
    wrangler(['r2', 'object', 'put', object, '--file', encrypted, '--remote']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { bookmark, object };
}

async function release() {
  const { RUNNER_TEMP, STAGE, BACKUP_BUCKET, BACKUP_ENCRYPTION_KEY, ALLOW_DESTRUCTIVE,
    CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;
  delete process.env.BACKUP_ENCRYPTION_KEY;
  if (!CLOUDFLARE_API_TOKEN || !CLOUDFLARE_ACCOUNT_ID) throw new Refusal('Missing Cloudflare credentials.');
  process.chdir(join(RUNNER_TEMP, 'delivery'));
  const config = JSON.parse(readFileSync('wrangler.json'));
  const plans = config.env[STAGE].d1_databases.map(plan);
  const total = field => plans.reduce((sum, item) => sum + item[field], 0);
  const summary = line => appendFileSync(GITHUB_STEP_SUMMARY, line + '\n\n');
  summary('D1 pending ' + total('pending') + ', destructive ' + total('destructive'));
  if (!total('pending')) return;
  if (total('unmarked') || (total('destructive') && ALLOW_DESTRUCTIVE !== 'true'))
    throw new Refusal('Destructive D1 migrations require first line "-- devops:destructive" and allow-destructive=true (H20).');
  const key = Buffer.from(BACKUP_ENCRYPTION_KEY ?? '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== BACKUP_ENCRYPTION_KEY)
    throw new Refusal('Pending migrations require BACKUP_ENCRYPTION_KEY (32 bytes in base64).');
  if (!/^[a-z0-9-]{3,63}$/.test(BACKUP_BUCKET ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(GITHUB_REPOSITORY ?? '') ||
      !/^[0-9a-f]{40}$/.test(GITHUB_SHA ?? '')) throw new Refusal('Invalid D1 backup destination.');

  const pending = plans.filter(item => item.pending);
  for (const { db } of pending) {
    const { bookmark, object } = await backup(db, key);
    summary('Bookmark `' + bookmark + '` · Backup `' + object + '`');
  }
  for (const { db } of pending) wrangler(['d1', 'migrations', 'apply', db, '--remote']);
  summary('D1 applied ' + total('pending'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await release(); }
  catch (error) {
    console.error(error instanceof Refusal ? error.message : 'D1 release failed.');
    process.exitCode = 1;
  }
}
