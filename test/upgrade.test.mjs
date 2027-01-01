// tools/check-upgrade.mjs: from the last release to the next and back, with items that must not change.
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { checkUpgrade } from '../tools/check-upgrade.mjs';
import { makeRelease } from '../tools/release.mjs';
import { root } from './data.mjs';

const SLUG = "(SELECT spellID FROM Spell WHERE spellSlug = 'acid-arrow')";
let tmp;
let first;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dnd-db-upgrade-'));
  first = release().out;
});
after(() => rmSync(tmp, { recursive: true, force: true }));

// A release of a copy of the repository, changed by `files`: name → text put at the end.
function release(files = {}, previous) {
  const copy = mkdtempSync(join(tmp, 'repo-'));
  for (const dir of ['migrations', 'seed']) cpSync(join(root, dir), join(copy, dir), { recursive: true });
  cpSync(join(root, 'tools/keys.json'), join(copy, 'tools/keys.json'), { recursive: true });
  for (const [name, text] of Object.entries(files)) appendFileSync(join(copy, name), `\n${text}\n`);
  const out = join(copy, 'dist');
  makeRelease({ root: copy, out, previous, commit: 'c0ffee' });
  return { out, copy };
}
// The same release with its release.sql edited by hand, as a fault in the tool would leave it.
function edited(dir, edit) {
  const out = mkdtempSync(join(tmp, 'edited-'));
  cpSync(dir, out, { recursive: true });
  const file = join(out, 'release.sql');
  const sql = readFileSync(file, 'utf8');
  const changed = edit(sql);
  assert.notEqual(changed, sql);
  writeFileSync(file, changed);
  return out;
}
const beforeMarker = (statement) => (sql) => {
  const at = sql.lastIndexOf('INSERT INTO DataRelease');
  return `${sql.slice(0, at)}${statement}\n${sql.slice(at)}`;
};

test('before the first release, the new one is loaded over itself', () => {
  const done = checkUpgrade({ next: first });
  assert.match(done[0], /^No release yet: v1\.0\.0/);
  assert.equal(done.length, 3);
});

test('from one release to the next and back', () => {
  const next = release(
    { 'seed/06-monsters.sql': `UPDATE Spell SET spellRange = '999 feet' WHERE spellSlug = 'acid-arrow';
DELETE FROM SpellClass WHERE spellID = ${SLUG};` },
    first,
  ).out;
  const done = checkUpgrade({ next, previous: first });
  assert.equal(done[0], 'From v1.0.0 to v1.1.0 and back.');
  assert.equal(done.filter((line) => /item rows unchanged/.test(line)).length, 2);
});

test('a release that changes an item is caught', () => {
  const next = edited(first, beforeMarker("UPDATE Item SET itemHeader = 'x' WHERE itemID = 2;"));
  assert.throws(() => checkUpgrade({ next, previous: first }), /the new release: rows of Item changed/);
  // With the label `touches-items` the change is named and allowed.
  assert.match(checkUpgrade({ next, previous: first, touchesItems: true }).join('\n'), /rows of Item changed, as touches-items/);
});

test('a release that leaves a row behind is caught', () => {
  // A release whose seeds no longer have one poison: only the retire step takes it from a database that has it.
  const copy = release({}, first).copy;
  const seed = join(copy, 'seed/01-reference.sql');
  writeFileSync(seed, readFileSync(seed, 'utf8').replace(/^INSERT INTO Poison .*VALUES \('Torpor'.*\n.*\n/m, ''));
  const next = join(copy, 'dist-2');
  assert.equal(makeRelease({ root: copy, out: next, previous: first, commit: 'c0ffee' }).version, 'v1.1.0');
  assert.ok(checkUpgrade({ next, previous: first }));
  const keeps = edited(next, (sql) => sql.replace(/^DELETE FROM "Poison".*\n/m, ''));
  // The load counts one row too many, and its marker refuses.
  assert.throws(() => checkUpgrade({ next: keeps, previous: first }), /the new release: CHECK constraint/);
});

test('a release that takes away a spell an item casts is refused', () => {
  const next = release(
    {
      'seed/06-monsters.sql': `DELETE FROM SpellClass WHERE spellID = (SELECT spellID FROM Spell WHERE spellSlug = 'fireball');
DELETE FROM MonsterSpell WHERE spellID = (SELECT spellID FROM Spell WHERE spellSlug = 'fireball');
DELETE FROM Spell WHERE spellSlug = 'fireball';`,
    },
    first,
  ).out;
  assert.throws(() => checkUpgrade({ next, previous: first }), /the new release: FOREIGN KEY constraint failed/);
});

test('a new column goes with the release before, a dropped one gives no way back', () => {
  const column = release({}, first);
  writeFileSync(join(column.copy, 'migrations/0005_mood.sql'), 'ALTER TABLE Spell ADD COLUMN spellMood TEXT;\n');
  assert.equal(makeRelease({ root: column.copy, out: column.out, previous: first, commit: 'c0ffee' }).version, 'v1.1.0');
  assert.match(checkUpgrade({ next: column.out, previous: first })[1], /old, old, new and old each loaded/);

  writeFileSync(join(column.copy, 'migrations/0006_no_mood.sql'), 'ALTER TABLE Spell DROP COLUMN spellMood;\n');
  const dropped = join(column.copy, 'dist-2');
  assert.equal(makeRelease({ root: column.copy, out: dropped, previous: column.out, commit: 'c0ffee' }).version, 'v2.0.0');
  assert.match(checkUpgrade({ next: dropped, previous: column.out })[1], /no way back/);
});

test('a release that gives a rarity another name is caught, though no item row changes', () => {
  // The names and slugs of two rarities change places: every item keeps its number, and now names the other one.
  const swap = (from, to) => `UPDATE Rarity SET rarityName = '${to}', raritySlug = '${to}' WHERE rarityName = '${from}';`;
  const next = release(
    { 'seed/06-monsters.sql': [swap('Common', 'x'), swap('Rare', 'Common'), swap('x', 'Rare')].join('\n') },
    first,
  ).out;
  assert.throws(() => checkUpgrade({ next, previous: first }), /the new release: what rows of \w+ point to by rarityID changed/);
  const allowed = checkUpgrade({ next, previous: first, touchesItems: true }).join('\n');
  assert.match(allowed, /point to by rarityID changed, as touches-items allows/);
});

// The three checks after a load that no fault above reaches, each with a release.sql made to fail it alone.
test('a release that leaves a link pointing nowhere is caught', () => {
  // A load is one transaction with the links enforced: only a file that gets out of both can leave one behind.
  const next = edited(
    first,
    beforeMarker(`COMMIT;
PRAGMA foreign_keys = OFF;
UPDATE SpellClass SET classID = 999999 WHERE spellID = ${SLUG};
PRAGMA foreign_keys = ON;
BEGIN;`),
  );
  assert.throws(() => checkUpgrade({ next }), /once more: \d+ links point nowhere/);
});

test('a release that treats a database with a release differently from an empty one is caught', () => {
  const next = edited(
    first,
    beforeMarker("UPDATE Spell SET spellRange = 'x' WHERE spellSlug = 'acid-arrow' AND EXISTS (SELECT 1 FROM DataRelease);"),
  );
  assert.throws(
    () => checkUpgrade({ next }),
    /once more: Spell is not as a load into an empty database leaves it: Acid Arrow/,
  );
});

test('a database that names another version than the one loaded is caught', () => {
  const next = edited(
    first,
    (sql) => `${sql}INSERT INTO DataRelease (version, state, dataSha256, rowsExpected, rowsFound)
  SELECT 'v9.9.9', 'loaded', '', 0, 0;\n`,
  );
  assert.throws(() => checkUpgrade({ next }), /once more: DataRelease says v9\.9\.9, not v1\.0\.0/);
});
