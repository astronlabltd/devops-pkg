import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBuild } from './build-tar.mjs';
import { parseManifest } from './manifest.mjs';

const { RUNNER_TEMP, EXPECTED, STAGE, GITHUB_OUTPUT } = process.env;
const archive = join(RUNNER_TEMP, 'incoming/build.tar');
const delivery = join(RUNNER_TEMP, 'delivery');
const build = await openBuild(archive, EXPECTED);
const { files } = build;
let config;
try {
  const manifest = files.get('.devops/deploy.json');
  if (!manifest || manifest.size > 4096) throw Error('Missing or oversized deploy manifest');
  config = parseManifest(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    build.read('.devops/deploy.json', 4096)));
} finally { build.close(); }
const { target, name, d1, smoke } = config;
if (target === 'cloudflare-worker') {
  if (!['staging', 'production'].includes(STAGE)) throw Error('Invalid stage');
  for (const db of d1 ?? []) {
    if (db.database_id[STAGE] === null)
      throw Error('D1 binding ' + db.binding + ' has no database_id for ' + STAGE + '. Provision it before release.');
  }
}
mkdirSync(delivery, { mode: 0o700 });

async function extract(key, destination) {
  if (!files.has(key)) throw Error('Missing ' + key);
  await build.extract(key, join(delivery, destination));
}

const payload = { 'cloudflare-worker': 'worker.mjs', 'android-aab': 'app.aab' }[target];
if (payload) await extract(payload, payload);
const outputs = ['target=' + target];
if (target === 'cloudflare-worker') {
  const worker = { name: name + '-' + STAGE };
  if (d1) {
    worker.d1_databases = [];
    for (const [i, db] of d1.entries()) {
      const dir = 'migrations-' + i;
      mkdirSync(join(delivery, dir));
      const prefix = db.migrations_dir + '/';
      let count = 0;
      for (const key of files.keys()) {
        if (!key.startsWith(prefix) || !/\.sql$/i.test(key)) continue;
        const file = key.slice(prefix.length);
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.sql$/.test(file)) throw Error('Invalid migration path');
        await extract(key, join(dir, file));
        count++;
      }
      if (!count) throw Error('Missing D1 migrations');
      worker.d1_databases.push({
        binding: db.binding, database_name: db.database_name,
        database_id: db.database_id[STAGE], migrations_dir: dir
      });
    }
    outputs.push('backup_bucket=' + config.backup_bucket);
  }
  if (smoke) outputs.push('smoke_url=' + smoke.url[STAGE], 'expect_status=' + smoke.expect_status);
  const configPath = join(delivery, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({
    main: 'worker.mjs', compatibility_date: config.compatibility_date ?? '2025-01-01',
    compatibility_flags: config.compatibility_flags, keep_vars: config.keep_vars,
    triggers: config.triggers, env: { [STAGE]: worker }
  }));
}
appendFileSync(GITHUB_OUTPUT, outputs.join('\n') + '\n');
