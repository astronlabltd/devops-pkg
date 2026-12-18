import assert from 'node:assert/strict';
import test from 'node:test';
import { parseManifest } from '../deploy/manifest.mjs';
import { isDestructive, pendingFiles } from '../scripts/release-d1.mjs';

test('D1 accepts only understood additive or scoped statements', () => {
  for (const sql of [
    'CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT);',
    'ALTER TABLE t ADD COLUMN active INTEGER DEFAULT 1;',
    'create unique index if not exists idx on t(v); CREATE VIEW v AS SELECT id FROM t;',
    '/* DROP TABLE t */ UPDATE t SET a=1 /* ; */ WHERE id=2; -- DELETE',
    "INSERT INTO t VALUES ('; DROP TABLE t; --', 'it''s /*');",
    'DELETE FROM t WHERE id IN (SELECT id FROM old);',
    'SELECT "DROP COLUMN", [DELETE], `UPDATE`, \'ALTER TABLE t RENAME\';',
    'CREATE TABLE t (id INTEGER REFERENCES other(id) ON DELETE CASCADE);',
    "CREATE TRIGGER g AFTER INSERT ON t WHEN EXISTS (SELECT 1 FROM t WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, 'no; DELETE'); END; CREATE TABLE z(a);"
  ]) assert.equal(isDestructive(sql), false, sql);
  for (const sql of [
    ...['TABLE', 'INDEX', 'VIEW', 'TRIGGER', 'COLUMN'].map(kind => 'DROP /* gap */ ' + kind + ' t;'),
    'ALTER TABLE t RENAME TO u;', 'ALTER TABLE t RENAME COLUMN a TO b;',
    'ALTER TABLE t DROP a;', 'ALTER TABLE t DROP COLUMN v;',
    'DELETE FROM t; SELECT 1 WHERE true;', "UPDATE t SET x='where';",
    'DELETE FROM t -- WHERE false', 'UPDATE t SET x=1 /* WHERE false */;',
    'UPDATE t SET x=(SELECT y FROM other WHERE id=2);',
    'UPDATE t SET "where"=1;', 'UPDATE t SET a=:where;',
    "INSERT INTO t VALUES ('--'); DROP TABLE t;", "SELECT ';'; /*x*/ DELETE FROM t;",
    'VACUUM;', 'BOGUS;', 'CREATE TABLE', 'UPDATE t SET x=1 WHERE', "SELECT 'bad", 'SELECT 1 /*',
    'CREATE TABLE t (', 'SELECT 1; nonsense;', 'SELECT 1;\0DROP TABLE t',
    'CREATE TRIGGER g AFTER INSERT ON t BEGIN DELETE FROM u; END;',
    'CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; UPDATE u SET a=1 WHERE id=1; END;',
    'CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1;', 'CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END; DROP TABLE t;'
  ]) assert.equal(isDestructive(sql), true, sql);
});

test('D1 list parser rejects ambiguous, malformed and truncated output', () => {
  assert.deepEqual(pendingFiles('banner\n✅ No migrations to apply!\n'), []);
  const table = 'Migrations to be applied:\n┌──┐\n│ Name │\n├──┤\n│ a.sql │\n├──┤\n│ b.sql │\n└──┘';
  assert.deepEqual(pendingFiles(table), ['a.sql', 'b.sql']);
  for (const output of ['', 'unknown', table.slice(0, -2), ...['a.sql', '../b.sql', 'bad', ''].map(x => table.replace('b.sql', x))])
    assert.throws(() => pendingFiles(output), /migration list/);
});

test('closed nested schema rejects incorrect stage maps, duplicate keys and unsafe destinations', () => {
  const db = { binding: 'DB', database_name: 'app-factory', migrations_dir: 'db/sql',
    database_id: { staging: 'stage-id', production: 'prod-id' } };
  const config = { target: 'cloudflare-worker', name: 'app-factory', backup_bucket: 'backup', d1: [db] };
  const url = { staging: 'https://staging.example.com', production: 'https://example.com' };
  const smoke = { url, expect_status: 200 };
  assert.deepEqual(parseManifest(JSON.stringify({ ...config, smoke })), { ...config, smoke });
  for (const change of [
    { backup_bucket: undefined }, { backup_bucket: 'bucket/path' }, { d1: undefined }, { d1: [] },
    { d1: [db, db] }, { d1: [{ ...db, build: 'bad' }] }, { d1: [{ ...db, database_id: { staging: 'x' } }] },
    { d1: [{ ...db, database_id: { ...db.database_id, dev: 'x' } }] },
    { d1: [{ ...db, migrations_dir: '../outside' }] }, { d1: [{ ...db, database_name: '--help' }] },
    { smoke: { ...smoke, headers: {} } }, { smoke: { ...smoke, expect_status: '200' } },
    { smoke: { ...smoke, url: { ...url, staging: 'file:///tmp/test' } } },
    { smoke: { ...smoke, url: { ...url, staging: 'https://user:pass@example.com' } } },
    { compatibility_date: '2025-02-29' }, { compatibility_flags: [42] }
  ]) assert.throws(() => parseManifest(JSON.stringify({ ...config, ...change })), /Invalid deploy/);
  assert.throws(() => parseManifest(JSON.stringify(config).replace('"stage-id"', '"s","staging":"x"')), /Invalid deploy/);
});

test('Worker schedules and variable preservation use a closed, typed manifest', () => {
  const worker = { target: 'cloudflare-worker', name: 'example' };
  const parse = change => parseManifest(JSON.stringify({ ...worker, ...change }));
  const hourly = '0 * * * *';
  for (const keep_vars of [true, false]) {
    const triggers = { crons: [hourly, '*/15 9-17 * 1,12 2-6', '59 23 31 12 7'] };
    assert.deepEqual(parse({ keep_vars, triggers }), { ...worker, keep_vars, triggers });
  }
  for (const change of [
    { keep_vars: 'false' }, { keep_vars: 1 }, { triggers: {} }, { crons: [hourly] },
    { triggers: { crons: [hourly], routes: [] } },
    ...[[], hourly, [hourly, hourly], [null], [42]].map(crons => ({ triggers: { crons } }))
  ]) assert.throws(() => parse(change), /Invalid deploy/);
  for (const cron of [
    '@hourly', '* * * *', '* * * * * *', '60 * * * *', '1 24 * * *', '* * 0 * *',
    '* * 32 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '*/99 * * * *',
    '1,,3 * * * *', '1 18-4 * * *', '0 0 * * 1-9', '0 * * * *\n', '0 * * * *;'
  ]) assert.throws(() => parse({ triggers: { crons: [hourly, cron] } }), /Invalid deploy/, cron);
});
