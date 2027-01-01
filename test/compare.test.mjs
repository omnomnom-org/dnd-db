// tools/compare.mjs says what is different between two states of the data, and what number that makes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareDatabases, levelOf, nextVersion, readKeys, render, snapshot } from '../tools/compare.mjs';
import { emptyDb, seededDb } from './data.mjs';

const keys = readKeys();
const base = seededDb();

// The difference that `sql` makes to the seeded data.
function changed(sql) {
  const db = seededDb();
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('PRAGMA ignore_check_constraints = ON');
  db.exec(sql);
  return { db, diff: compareDatabases(base, db) };
}
const shown = ({ db, diff }) => render(diff, snapshot(db, keys), snapshot(base, keys));

test('keys.json names every table once, and a key that the table has', () => {
  const db = emptyDb();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite~_%' ESCAPE '~'")
    .all()
    .map((r) => r.name)
    .sort();
  const named = [...Object.keys(keys.release), ...keys.live, ...keys.unowned, ...keys.marker].sort();
  assert.deepEqual(named, tables);
  for (const [table, key] of Object.entries(keys.release)) {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
    assert.ok(key.length && key.every((c) => columns.includes(c)), `${table}: ${key}`);
  }
});

test('a table without a key stops the comparison', () => {
  const db = seededDb();
  db.exec('CREATE TABLE Familiar (familiarName TEXT)');
  assert.throws(() => compareDatabases(base, db), /table Familiar is not in tools\/keys\.json/);
});

test('the same data under other ids is the same data', () => {
  const { diff } = changed(`
    UPDATE Spell SET spellID = spellID + 5000;
    UPDATE SpellClass SET spellID = spellID + 5000;
    UPDATE MonsterSpell SET spellID = spellID + 5000;
    UPDATE SpeciesTrait SET speciesTraitID = 9000 - speciesTraitID;`);
  assert.deepEqual(diff.tables, {});
  assert.equal(levelOf(diff), null);
});

test('a changed value is a patch, and names the row', () => {
  const result = changed("UPDATE Spell SET spellRange = '999 feet' WHERE spellSlug = 'acid-arrow'");
  assert.deepEqual(Object.keys(result.diff.tables), ['Spell']);
  const [row] = result.diff.tables.Spell.changed;
  assert.equal(row.label, 'Acid Arrow');
  assert.deepEqual(row.columns.map((c) => [c.name, c.before, c.after]), [['spellRange', '90 feet', '999 feet']]);
  assert.equal(levelOf(result.diff), 'patch');
  assert.equal(levelOf(result.diff, { breaking: true }), 'major');
  assert.match(shown(result), /\*\*Acid Arrow\*\*\n\n- spellRange: `90 feet` → `999 feet`/);
});

test('rows added and removed are a minor release, named and not numbered', () => {
  const result = changed(`
    DELETE FROM SpellClass WHERE spellID = (SELECT spellID FROM Spell WHERE spellSlug = 'acid-arrow');
    INSERT INTO Language (languageName, languageKind, sourceID) VALUES ('Made Up', 'rare', 1);`);
  assert.deepEqual(result.diff.tables.SpellClass.removed.map((r) => r.label), ['Acid Arrow, Wizard']);
  assert.deepEqual(result.diff.tables.Language.added.map((r) => r.label), ['Made Up']);
  assert.equal(levelOf(result.diff), 'minor');
  assert.match(shown(result), /### Removed\n\n- Acid Arrow, Wizard/);
});

test('a long text is cut to what changed in it', () => {
  const result = changed(`UPDATE Spell SET spellDescription = replace(spellDescription, 'acid', 'cheese')
    WHERE spellSlug = 'acid-arrow'`);
  const text = shown(result);
  assert.match(text, /spellDescription \(long text, only what changed\)/);
  assert.match(text, /now `.*cheese/);
  assert.ok(text.length < 2000, `${text.length} characters`);
});

test('a link that was lost is listed on its own', () => {
  const { db, diff } = changed(`UPDATE Background SET toolEquipmentID = NULL
    WHERE backgroundID = (SELECT min(backgroundID) FROM Background WHERE toolEquipmentID IS NOT NULL)`);
  assert.equal(diff.lost.length, 1);
  assert.equal(diff.lost[0].table, 'Background');
  assert.equal(diff.lost[0].column, 'toolEquipmentID');
  assert.match(render(diff, snapshot(db, keys), snapshot(base, keys)), /## Links that were lost/);
});

test('a link that is part of the key counts as lost, not as another row', () => {
  const { diff } = changed(`UPDATE MonsterGear SET equipmentID = NULL WHERE monsterGearID =
    (SELECT min(monsterGearID) FROM MonsterGear WHERE equipmentID IS NOT NULL)`);
  assert.deepEqual(diff.lost.map((l) => [l.table, l.column]), [['MonsterGear', 'equipmentID']]);
  assert.deepEqual([diff.tables.MonsterGear.added, diff.tables.MonsterGear.removed], [[], []]);
});

test('what the schema changes counts', () => {
  assert.equal(levelOf(changed('ALTER TABLE Spell ADD COLUMN spellMood TEXT').diff), 'minor');
  assert.equal(levelOf(changed('ALTER TABLE Spell DROP COLUMN spellHigherLevel').diff), 'major');
  assert.equal(levelOf(changed('CREATE INDEX SpellByRange ON Spell (spellRange)').diff), 'patch');
  assert.equal(levelOf(changed('DELETE FROM Poison WHERE 0').diff), null);
  // An item table holds no row of a release, but its columns are the release's.
  const dropped = changed('ALTER TABLE Item DROP COLUMN itemUrl');
  assert.equal(levelOf(dropped.diff), 'major');
  assert.match(shown(dropped), /column removed: Item\.itemUrl/);
  const added = changed('ALTER TABLE Item ADD COLUMN itemMood TEXT');
  assert.equal(levelOf(added.diff), 'minor');
  assert.match(shown(added), /new column: Item\.itemMood\n/);
});

test('the number of the next release', () => {
  assert.equal(nextVersion('v1.2.3', 'patch'), 'v1.2.4');
  assert.equal(nextVersion('v1.2.3', 'minor'), 'v1.3.0');
  assert.equal(nextVersion('v1.2.3', 'major'), 'v2.0.0');
  assert.throws(() => nextVersion('1.2', 'patch'));
});
