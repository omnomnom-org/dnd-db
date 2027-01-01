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

test('a name that Markdown would read something into is shown as text, wherever it stands', () => {
  const names = ['<img src=x>', '@octocat', '[x](y)', 'see https://example.com', 'www.example.com'];
  const added = changed(
    names.map((n) => `INSERT INTO Language (languageName, languageKind, sourceID) VALUES ('${n}', 'rare', 1);`).join(''),
  );
  const renamed = changed(`UPDATE Spell SET spellName = '<b>Acid</b> #1' WHERE spellSlug = 'acid-arrow'`);
  for (const n of names) assert.ok(shown(added).includes(`\n- \`${n}\``), n);
  // A changed row is headed by the name it had before.
  const back = render(compareDatabases(renamed.db, base), snapshot(base, keys), snapshot(renamed.db, keys));
  assert.match(back, /^\*\*`<b>Acid<\/b> #1`\*\*$/m);
  // So is a lost link.
  const rename = `UPDATE Background SET backgroundName = '@octocat'
    WHERE backgroundID = (SELECT min(backgroundID) FROM Background WHERE toolEquipmentID IS NOT NULL);`;
  const named = changed(rename);
  const lost = changed(`${rename} UPDATE Background SET toolEquipmentID = NULL WHERE backgroundName = '@octocat'`);
  const line = render(compareDatabases(named.db, lost.db), snapshot(lost.db, keys), snapshot(named.db, keys));
  assert.match(line, /^- Background, `@octocat`: /m);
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

// A table built again, as a migration does for a change SQLite has no ALTER for.
function rebuilt(table, edit) {
  const db = seededDb();
  db.exec('PRAGMA foreign_keys = OFF');
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table);
  const next = edit(sql);
  assert.notEqual(next, sql);
  db.exec(`${next.replace(`CREATE TABLE ${table}`, 'CREATE TABLE Rebuilt')};
    INSERT INTO Rebuilt SELECT * FROM ${table};
    DROP TABLE ${table};
    ALTER TABLE Rebuilt RENAME TO ${table};`);
  return { db, diff: compareDatabases(base, db) };
}

test('a changed rule of a table is a minor release, told with what it was and is', () => {
  const edits = {
    'a CHECK': (sql) => sql.replace('BETWEEN 1 AND 100', 'BETWEEN 1 AND 200'),
    'ON DELETE': (sql) => sql.replace('REFERENCES Source(sourceID)', 'REFERENCES Source(sourceID) ON DELETE CASCADE'),
    'a DEFAULT': (sql) => sql.replace('trinketText TEXT NOT NULL', "trinketText TEXT NOT NULL DEFAULT ''"),
    COLLATE: (sql) => sql.replace('trinketText TEXT NOT NULL', 'trinketText TEXT NOT NULL COLLATE NOCASE'),
    'UNIQUE on a column': (sql) => sql.replace('trinketText TEXT NOT NULL', 'trinketText TEXT NOT NULL UNIQUE'),
    'UNIQUE on the table': (sql) => sql.replace(/\n\)$/, ',\n  UNIQUE (trinketText, sourceID)\n)'),
  };
  for (const [what, edit] of Object.entries(edits)) {
    const result = rebuilt('Trinket', edit);
    assert.equal(levelOf(result.diff), 'minor', what);
    assert.match(shown(result), /## Tables and columns\n\n- rules of Trinket[^\n]*:\n  - was [^\n]+\n    now [^\n]+/, what);
  }
  const text = shown(rebuilt('Trinket', edits['a CHECK']));
  assert.match(text, /- rules of Trinket\.trinketRoll:\n  - was `[^`]*BETWEEN 1 AND 100\)`\n    now `[^`]*BETWEEN 1 AND 200\)`/);
});

test('an index that rules something else is a minor release, a plain one that only finds rows is not', () => {
  const unique = changed('CREATE UNIQUE INDEX TrinketText ON Trinket (trinketText)');
  assert.equal(levelOf(unique.diff), 'minor');
  assert.match(shown(unique), /- rules of index TrinketText:\n  - was \(none\)\n    now `CREATE UNIQUE INDEX/);
  const db = seededDb();
  db.exec('CREATE INDEX SpellByRange ON Spell (spellRange)');
  const other = seededDb();
  other.exec('CREATE INDEX SpellByRange ON Spell (spellRange COLLATE NOCASE)');
  const diff = compareDatabases(db, other);
  assert.equal(levelOf(diff), 'minor');
  assert.deepEqual(diff.rulesChanged.map((r) => r.what), ['index SpellByRange']);
});

test('a CREATE statement that is only laid out differently is no change', () => {
  const result = rebuilt('Trinket', (sql) =>
    sql.replace('trinketText TEXT NOT NULL', '"trinketText"   text /* a comment, with a comma */ not null -- another\n'),
  );
  assert.deepEqual([result.diff.rulesChanged, levelOf(result.diff)], [[], null]);
  const a = seededDb();
  a.exec('CREATE INDEX SpellByRange ON Spell (spellRange)');
  const b = seededDb();
  b.exec('CREATE  INDEX SpellByRange ON "Spell" ( spellRange ) -- by range\n');
  assert.equal(levelOf(compareDatabases(a, b)), null);
  // A column that comes or goes changes the statement, not the rules of the others.
  assert.deepEqual(changed('ALTER TABLE Trinket ADD COLUMN trinketMood TEXT').diff.rulesChanged, []);
  assert.deepEqual(changed('ALTER TABLE Spell DROP COLUMN spellHigherLevel').diff.rulesChanged, []);
});
