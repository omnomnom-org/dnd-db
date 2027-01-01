// tools/check-database.mjs turns red on each kind of fault it is there for. Each test breaks
// a copy of migrations/, seed/ and tools/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { makeRelease } from '../tools/release.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

function inCopy(body) {
  const copy = mkdtempSync(join(tmpdir(), 'dnd-db-'));
  try {
    for (const dir of ['migrations', 'seed', 'tools']) {
      cpSync(join(root, dir), join(copy, dir), { recursive: true });
    }
    body(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
const check = (copy, ...args) => {
  const script = join(copy, 'tools/check-database.mjs');
  return spawnSync(process.execPath, ['--no-warnings', script, ...args], { encoding: 'utf8' });
};
// The check of a copy with `sql` at the end of `file` has to fail and say `message`.
const fails = (file, sql, message) =>
  inCopy((copy) => {
    appendFileSync(join(copy, file), `\n${sql}\n`);
    const run = check(copy);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, message);
  });
const LAST_SEED = 'seed/07-items-backfill.sql';

test('an empty database takes the migrations and seeds, and can be kept as a file', () => {
  inCopy((copy) => {
    const file = join(copy, 'dnd.sqlite');
    const run = check(copy, file);
    assert.equal(run.status, 0, run.stderr);
    const db = new DatabaseSync(file, { readOnly: true });
    assert.equal(db.prepare('SELECT count(*) AS n FROM Spell').get().n, 339);
    assert.equal(db.prepare('SELECT count(*) AS n FROM Item').get().n, 0);
    db.close();

    const again = check(copy, file);
    assert.equal(again.status, 1, 'wrote over a file');
  });
});

test('a missing row', () => {
  fails(
    LAST_SEED,
    'DELETE FROM Poison WHERE poisonID = (SELECT min(poisonID) FROM Poison);',
    /FAIL Poison: 13 rows, rows\.json says 14/,
  );
});

test('a row of Item in a seed', () => {
  fails(
    LAST_SEED,
    "INSERT INTO Item (itemID, itemName) VALUES (1, 'Made up');",
    /FAIL Item: 1 rows, rows\.json says 0/,
  );
});

test('a statement that breaks a foreign key', () => {
  fails(
    LAST_SEED,
    'UPDATE Skill SET abilityID = 999;',
    /FAIL seed\/07-items-backfill\.sql: FOREIGN KEY constraint failed/,
  );
});

test('a foreign key that points nowhere, written with the keys switched off', () => {
  fails(
    LAST_SEED,
    'PRAGMA foreign_keys = OFF; UPDATE Skill SET abilityID = 999;',
    /FAIL foreign_key_check: /,
  );
});

test('a value its column does not allow, written with the checks switched off', () => {
  fails(
    LAST_SEED,
    'PRAGMA ignore_check_constraints = ON; UPDATE Spell SET spellConcentration = 7;',
    /FAIL integrity_check: CHECK constraint failed in Spell/,
  );
});

test('a table that rows.json does not know', () => {
  fails('migrations/0003_game_data_tables.sql', 'CREATE TABLE Extra (x);',
    /FAIL Extra: 0 rows, rows\.json says nothing/);
});

test('writes no file when it fails', () => {
  inCopy((copy) => {
    appendFileSync(join(copy, LAST_SEED), '\nDELETE FROM Poison;\n');
    const file = join(copy, 'dnd.sqlite');
    assert.equal(check(copy, file).status, 1);
    assert.equal(existsSync(file), false);
  });
});

test('a table that only rows.json knows', () => {
  inCopy((copy) => {
    const file = join(copy, 'tools/rows.json');
    const rows = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...rows, Familiar: 1 }));
    const run = check(copy);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, /FAIL Familiar: no such table, rows\.json says 1/);
  });
});

test('a release.sql in place of the seeds', () => {
  inCopy((copy) => {
    makeRelease({ root: copy, out: join(copy, 'dist'), commit: 'c0ffee' });
    const file = join(copy, 'dist/release.sql');
    const run = check(copy, '--release', file);
    assert.equal(run.status, 0, run.stderr);
    // Every row that rows.json counts, and the one that says which release this is.
    const counts = Object.values(JSON.parse(readFileSync(join(copy, 'tools/rows.json'), 'utf8')));
    assert.match(run.stdout, new RegExp(` ${counts.reduce((sum, n) => sum + n, 1)} rows`));

    appendFileSync(file, 'DELETE FROM Poison;\n');
    assert.match(check(copy, '--release', file).stderr, /FAIL Poison: 0 rows, rows\.json says 14/);
  });
});
