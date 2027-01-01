// scripts/srd/check-srd-seed.mjs turns red on what a count of rows does not show. Each test
// breaks a copy of migrations/, seed/ and scripts/.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// What the check says of a copy with `sql` at the end of the last seed.
function checkAfter(sql) {
  const copy = mkdtempSync(join(tmpdir(), 'dnd-db-'));
  try {
    for (const dir of ['migrations', 'seed', 'scripts']) {
      cpSync(join(root, dir), join(copy, dir), { recursive: true });
    }
    appendFileSync(join(copy, 'seed/07-items-backfill.sql'), `\n${sql}\n`);
    const script = join(copy, 'scripts/srd/check-srd-seed.mjs');
    return spawnSync(process.execPath, ['--no-warnings', script], { encoding: 'utf8' });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

test('the seeds as they are', () => {
  const run = checkAfter('');
  assert.equal(run.status, 0, run.stderr);
});

// [what is wrong, the statements, what the check has to say]
const BREAKS = [
  [
    'a row that only the second load gets right',
    `CREATE TABLE IF NOT EXISTS Loads (n);
     INSERT INTO Loads VALUES (1);
     UPDATE Skill SET skillDescription = (SELECT count(*) FROM Loads) WHERE skillSlug = 'arcana';`,
    /FAIL Skill: 18 rows, then 18 on re-run, 1 of them not the same/,
  ],
  ['a seed that deletes an item', 'DELETE FROM Item WHERE itemID = 4;', /FAIL Item: a seed removed/],
  ['a seed that hides the items', 'UPDATE Item SET active = 0;', /FAIL Item: a seed removed/],
  ['a seed that adds an item', "INSERT INTO Item (itemID, itemName) VALUES (9, 'Made up');", /FAIL/],
];
for (const [name, sql, message] of BREAKS) {
  test(name, () => {
    const run = checkAfter(sql);
    assert.equal(run.status, 1, run.stdout);
    assert.match(run.stderr, message);
  });
}
