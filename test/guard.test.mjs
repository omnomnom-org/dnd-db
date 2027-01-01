// tools/guard.py refuses every statement a release may not make, and lets a release pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeRelease } from '../tools/release.mjs';
import { root } from './data.mjs';

let tmp;
let releaseSql;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dnd-db-guard-'));
  for (const dir of ['migrations', 'seed', 'tools']) cpSync(join(root, dir), join(tmp, dir), { recursive: true });
  makeRelease({ root: tmp, out: join(tmp, 'dist'), commit: 'c0ffee' });
  releaseSql = readFileSync(join(tmp, 'dist/release.sql'), 'utf8');
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const guard = (...args) =>
  spawnSync('python3', ['-I', join(root, 'tools/guard.py'), '--root', tmp, ...args], { encoding: 'utf8' });
function guardSql(sql, ...args) {
  const file = join(tmp, 'try.sql');
  writeFileSync(file, sql);
  return guard(...args, file);
}
const refused = (run) => {
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /^FAIL /);
};

test('a release passes', () => {
  const run = guard(join(tmp, 'dist/release.sql'));
  assert.equal(run.status, 0, run.stderr);
});

const BAD = [
  'DELETE FROM Item WHERE itemID=1',
  '/* x */ dElEtE from "Item"',
  'REPLACE INTO Item(itemID) VALUES(1)',
  "UPDATE Item SET itemSlug='x' WHERE itemSlug IS NULL",
  'UPDATE OR IGNORE [Item] SET itemName=itemName',
  'DELETE FROM ItemVariant',
  'INSERT INTO ItemSpell(itemID,spellID) VALUES(1,1)',
  'INSERT INTO ItemAttunementReq(itemID,classID) VALUES(1,1)',
  'CREATE TRIGGER z AFTER INSERT ON Spell BEGIN DELETE FROM Item; END',
  'CREATE TEMP TRIGGER z AFTER INSERT ON Spell BEGIN DELETE FROM Item; END',
  'CREATE VIEW v AS SELECT 1',
  'DROP TABLE Item',
  'ALTER TABLE Item ADD COLUMN q',
  'PRAGMA foreign_keys=off',
  "ATTACH ':memory:' AS z",
  'BEGIN',
  'DELETE FROM DataRelease',
  'DELETE FROM MagicItemTable',
  'WITH q AS (SELECT 1) DELETE FROM Item',
  'DELETE FROM d1_migrations',
  'VACUUM',
  'DELETE FROM sqlite_sequence',
];
for (const sql of BAD) {
  test(`refused: ${sql}`, () => {
    refused(guardSql(`${sql};`));
    // The same at the end of a file that is otherwise a release.
    refused(guardSql(`${releaseSql}\n${sql};\n`));
  });
}

test('refused: the item backfill', () => {
  const run = guardSql(readFileSync(join(root, 'seed/07-items-backfill.sql'), 'utf8'));
  refused(run);
  assert.match(run.stderr, /not allowed: (DELETE|UPDATE) Item/);
});

// A migration of its own, numbered after those there are.
function guardMigration(sql, ...args) {
  const file = join(tmp, 'migrations/0005_try.sql');
  writeFileSync(file, sql);
  try {
    return guard(...args);
  } finally {
    rmSync(file);
  }
}

test('a migration may make and change what is not an item table', () => {
  const run = guardMigration(`
    CREATE TABLE Familiar (familiarID INTEGER PRIMARY KEY, familiarName TEXT);
    CREATE INDEX FamiliarByName ON Familiar (familiarName);
    ALTER TABLE Spell ADD COLUMN spellMood TEXT;
    UPDATE Spell SET spellMood = 'calm';
    PRAGMA defer_foreign_keys = on;
    DROP TABLE Familiar;`);
  assert.equal(run.status, 0, run.stderr);
});

for (const sql of [
  'CREATE TRIGGER z AFTER INSERT ON Spell BEGIN SELECT 1; END;',
  'DROP TRIGGER Item_itemID_not_null_on_insert;',
  'PRAGMA foreign_keys = off;',
  'BEGIN; COMMIT;',
  "ATTACH ':memory:' AS z;",
  'CREATE VIRTUAL TABLE v USING fts5(a);',
  'DELETE FROM d1_migrations;',
]) {
  test(`refused in a migration, label or not: ${sql}`, () => {
    refused(guardMigration(sql, '--touches-items'));
  });
}

for (const sql of [
  'ALTER TABLE Item ADD COLUMN itemMood TEXT;',
  "UPDATE Item SET itemName = 'x';",
  'CREATE INDEX ItemByName ON Item (itemName);',
  'DROP TABLE ItemSpell;',
  // These reach an item table without naming it.
  'DROP TABLE Spell;',
  'ALTER TABLE Class RENAME TO Calling;',
]) {
  test(`a migration needs touches-items for: ${sql}`, () => {
    refused(guardMigration(sql));
    const labelled = guardMigration(sql, '--touches-items');
    assert.equal(labelled.status, 0, labelled.stderr);
  });
}

const LONG = `'${'é'.repeat(50_000)}'`; // 100,002 bytes in 50,002 characters

for (const [what, sql, why] of [
  ['an empty file', '', /no statement in it/],
  ['a file of comments', '-- nothing\n/* at all; */\n;\n', /no statement in it/],
  ['a statement over 100,000 bytes', `-- a text of its own; and one more\nUPDATE Spell SET spellRange = ${LONG};`,
    /a statement of \d+ bytes, D1 takes 100000/],
]) {
  test(`refused in a release and in a migration: ${what}`, () => {
    for (const run of [guardSql(sql), guardMigration(sql)]) {
      refused(run);
      assert.match(run.stderr, why);
    }
  });
}

test('statements that are long only together pass', () => {
  const one = `UPDATE Spell SET spellRange = '${'a;'.repeat(30_000)}' WHERE 0;\n`;
  const run = guardSql(one + one);
  assert.equal(run.status, 0, run.stderr);
});

test('a migration the release before has needs no label again, a later one does', () => {
  const previous = join(tmp, 'previous');
  mkdirSync(previous);
  const sql = 'ALTER TABLE Item ADD COLUMN itemMood TEXT;';
  writeFileSync(join(previous, 'manifest.json'), JSON.stringify({ lastMigration: 'migrations/0005_zz.sql' }));
  const released = guardMigration(sql, '--previous', previous);
  assert.equal(released.status, 0, released.stderr);
  writeFileSync(join(previous, 'manifest.json'), JSON.stringify({ lastMigration: 'migrations/0004_data_release.sql' }));
  refused(guardMigration(sql, '--previous', previous));
});
