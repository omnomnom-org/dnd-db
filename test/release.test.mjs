// tools/release.mjs: the files of a release, the retire step and the marker.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { compare, compareDatabases, load, readKeys, snapshot } from '../tools/compare.mjs';
import { ASSETS, makeRelease, statements } from '../tools/release.mjs';
import { unpack } from '../tools/tar.mjs';
import { emptyDb, root } from './data.mjs';

const keys = readKeys();
let tmp;
let first; // the folder of v1.0.0
let releaseSql;
let full; // a database file that holds v1.0.0
const read = (dir, name) => readFileSync(join(dir, name));

// A copy of what a release is made from, to change.
function copyRepo() {
  const copy = mkdtempSync(join(tmp, 'repo-'));
  for (const dir of ['migrations', 'seed']) cpSync(join(root, dir), join(copy, dir), { recursive: true });
  cpSync(join(root, 'tools/keys.json'), join(copy, 'tools/keys.json'), { recursive: true });
  return copy;
}
const release = (from, previous, options) => {
  const out = mkdtempSync(join(tmp, 'out-'));
  const result = makeRelease({ root: from, out, previous, commit: 'c0ffee', ...options });
  return { ...result, out };
};

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dnd-db-release-'));
  first = release(root).out;
  releaseSql = read(first, 'release.sql').toString('utf8');
  full = join(tmp, 'v1.sqlite');
  const db = emptyDb();
  load(db, releaseSql);
  db.prepare('VACUUM INTO ?').run(full);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

test('the manifest says whether the release was allowed to touch items', () => {
  assert.equal(JSON.parse(read(first, 'manifest.json')).touchesItems, false);
  for (const [flags, expected] of [
    [[], false],
    [['--touches-items'], true],
  ]) {
    const out = mkdtempSync(join(tmp, 'out-'));
    const args = ['--no-warnings', join(root, 'tools/release.mjs'), '--out', out, '--commit', 'c0ffee', ...flags];
    const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(read(out, 'manifest.json')).touchesItems, expected);
  }
});

test('the first release is v1.0.0, and its manifest says what is in it', () => {
  assert.deepEqual(readdirSync(first).sort(), [...ASSETS].sort());
  const manifest = JSON.parse(read(first, 'manifest.json'));
  assert.equal(manifest.version, 'v1.0.0');
  assert.equal(manifest.previous, null);
  assert.equal(manifest.commit, 'c0ffee');
  assert.equal(manifest.lastMigration, 'migrations/0004_data_release.sql');
  for (const [name, sha256] of Object.entries(manifest.files)) {
    assert.equal(createHash('sha256').update(read(first, name)).digest('hex'), sha256, name);
  }
  assert.deepEqual(Object.keys(manifest.rows), Object.keys(keys.release));
  assert.equal(manifest.rows.Spell, 339);
  const files = unpack(read(first, 'data.tar.gz'));
  assert.ok(files.has('seed/07-items-backfill.sql') && files.has('schema.sql'));
  assert.ok(files.get('schema.sql').equals(read(first, 'schema.sql')));
});

test('the same input gives the same bytes', () => {
  const again = release(copyRepo()).out;
  for (const name of ASSETS) assert.ok(read(first, name).equals(read(again, name)), name);
});

test('the load writes the marker, and no item', () => {
  const db = new DatabaseSync(full, { readOnly: true });
  const row = db.prepare('SELECT version, state, rowsExpected, rowsFound, dataSha256 FROM DataRelease').get();
  const total = Object.values(JSON.parse(read(first, 'manifest.json')).rows).reduce((a, b) => a + b, 0);
  assert.deepEqual([row.version, row.state, row.rowsExpected, row.rowsFound], ['v1.0.0', 'loaded', total, total]);
  assert.equal(row.dataSha256, createHash('sha256').update(read(first, 'data.tar.gz')).digest('hex'));
  for (const table of [...keys.live, ...keys.unowned]) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n, 0, table);
  }
  db.close();
});

test('a load that fails in its last statement leaves nothing behind', () => {
  const total = /'loaded', '\w+', (\d+),/.exec(releaseSql)[1];
  const broken = releaseSql.replace(`, ${total}, (SELECT`, `, ${Number(total) + 1}, (SELECT`);
  assert.notEqual(broken, releaseSql);

  const empty = emptyDb();
  assert.throws(() => load(empty, broken), /CHECK constraint failed/);
  for (const table of [...Object.keys(keys.release), 'DataRelease']) {
    assert.equal(empty.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n, 0, table);
  }

  const file = join(tmp, 'broken.sqlite');
  copyFileSync(full, file);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON; UPDATE Spell SET spellRange = 'changed'");
  assert.throws(() => load(db, broken), /CHECK constraint failed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM Spell WHERE spellRange = 'changed'").get().n, 339);
  db.close();
});

// A row that `table` does not have: one of its rows with other values where the table holds a row only once.
function addRow(db, table) {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
  const fks = new Map(db.prepare(`PRAGMA foreign_key_list("${table}")`).all().map((f) => [f.from, f]));
  const key = keys.release[table];
  const pk = columns.filter((c) => c.pk);
  const surrogate =
    pk.length === 1 && /^int/i.test(pk[0].type) && !fks.has(pk[0].name) && !key.includes(pk[0].name) && pk[0].name;
  const unique = new Set(key);
  for (const index of db.prepare(`PRAGMA index_list("${table}")`).all().filter((i) => i.unique)) {
    for (const c of db.prepare(`PRAGMA index_info("${index.name}")`).all()) unique.add(c.name);
  }
  const srd = "(SELECT sourceID FROM Source WHERE sourceAbbrev = 'SRD 5.2.1')";
  const hasSource = (t) => db.prepare(`PRAGMA table_info("${t}")`).all().some((c) => c.name === 'sourceID');
  const ofSrd = (t) => (hasSource(t) ? ` WHERE sourceID = ${srd}` : '');
  // The values a link may have: those of rows of the SRD, and last one that points nowhere.
  const targets = (fk) => {
    const to = fk.to ?? db.prepare(`PRAGMA table_info("${fk.table}")`).all().find((c) => c.pk).name;
    const rows = db.prepare(`SELECT "${to}" AS v FROM "${fk.table}"${ofSrd(fk.table)}`).all();
    return [...rows.map((r) => r.v), 100_000];
  };

  const template = db.prepare(`SELECT * FROM "${table}"${ofSrd(table)} LIMIT 1`).get() ?? {};
  const row = {};
  for (const c of columns) {
    if (c.name === surrogate) continue;
    const fk = fks.get(c.name);
    let value = template[c.name] ?? null;
    if (value === null) {
      if (fk) value = targets(fk)[0];
      else if (c.notnull) value = /int|real/i.test(c.type) ? 1 : 'x';
    }
    if (unique.has(c.name) && !fk) value = typeof value === 'number' || /int|real/i.test(c.type) ? value + 1000 : `${value}x`;
    row[c.name] = value;
  }
  const names = Object.keys(row);
  const insert = db.prepare(
    `INSERT INTO "${table}" (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  );
  // Try the links that are part of what makes the row one of a kind, until the row is a new one.
  const links = names.filter((n) => fks.has(n) && unique.has(n));
  const taken = new Set(db.prepare(`SELECT ${key.join(', ')} FROM "${table}"`).all().map((r) => JSON.stringify(Object.values(r))));
  const choices = links.reduce(
    (all, name) => all.flatMap((c) => targets(fks.get(name)).map((v) => ({ ...c, [name]: v }))),
    [{}],
  );
  for (const choice of choices) {
    const candidate = { ...row, ...choice };
    if (taken.has(JSON.stringify(key.map((k) => candidate[k])))) continue;
    try {
      return Number(insert.run(...names.map((n) => candidate[n])).lastInsertRowid);
    } catch (err) {
      if (!/UNIQUE/.test(err.message)) throw err;
    }
  }
  throw new Error(`no new row for ${table}`);
}

test('in every table a release owns, a row more and a row less are found, and the load takes the row away', () => {
  const file = join(tmp, 'table.sqlite');
  const v1 = new DatabaseSync(full, { readOnly: true });
  const clean = snapshot(v1, keys);
  const filled = JSON.parse(read(first, 'manifest.json')).rows;
  for (const table of Object.keys(keys.release)) {
    const open = () => {
      copyFileSync(full, file);
      const db = new DatabaseSync(file);
      db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
      return db;
    };
    const names = (diff, kind) => (diff.tables[table]?.[kind] ?? []).map((r) => r.label);

    let db = open();
    addRow(db, table);
    const more = compare(clean, snapshot(db, keys));
    assert.equal(names(more, 'added').length, 1, `${table}: ${JSON.stringify(names(more, 'added'))}`);
    assert.ok(names(more, 'added')[0].length, table);
    assert.deepEqual(names(more, 'removed'), [], table);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
    if (table === 'Source') {
      // The one table where a load leaves a row of somebody else's: items may point to it.
      load(db, releaseSql);
      assert.equal(compareDatabases(v1, db).tables.Source.added.length, 1);
    } else {
      load(db, releaseSql);
      assert.deepEqual(compareDatabases(v1, db).tables, {}, table);
    }
    db.close();

    if (!filled[table]) continue;
    db = open();
    const { n } = db.prepare(`SELECT count(*) AS n FROM "${table}"`).get();
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all().filter((c) => c.pk).map((c) => c.name);
    const id = columns.length ? columns.join(', ') : 'rowid';
    db.exec(`DELETE FROM "${table}" WHERE (${id}) = (SELECT ${id} FROM "${table}" ORDER BY ${id} DESC LIMIT 1)`);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n, n - 1, table);
    const less = compare(clean, snapshot(db, keys));
    assert.equal(names(less, 'removed').length, 1, `${table}: ${JSON.stringify(less.tables[table])}`);
    assert.deepEqual(names(less, 'added'), [], table);
    db.close();
  }
  v1.close();
});

test('nothing changed: no release and no files', () => {
  const result = release(copyRepo(), first);
  assert.equal(result.version, null);
  assert.deepEqual(readdirSync(result.out), []);
});

test('what changed since the release before names the next one', () => {
  const copy = copyRepo();
  appendFileSync(join(copy, 'seed/06-monsters.sql'), "\nUPDATE Spell SET spellRange = '999 feet' WHERE spellSlug = 'acid-arrow';\n");
  const patch = release(copy, first);
  assert.equal(patch.version, 'v1.0.1');
  assert.match(read(patch.out, 'changes.md').toString(), /What is different from v1\.0\.0\.[\s\S]*\*\*1 row changed \(1 value\)[\s\S]*`90 feet` → `999 feet`/);
  assert.equal(JSON.parse(read(patch.out, 'manifest.json')).previous, 'v1.0.0');
  assert.equal(release(copy, first, { breaking: true }).version, 'v2.0.0');

  appendFileSync(join(copy, 'seed/06-monsters.sql'), "\nDELETE FROM SpellClass WHERE spellID = (SELECT spellID FROM Spell WHERE spellSlug = 'acid-arrow');\n");
  assert.equal(release(copy, first).version, 'v1.1.0');
});

test('a seed that deletes some rows of a table does not take that table out of the retire step', () => {
  const retired = (dir) => /^DELETE FROM "Poison" WHERE .*NOT IN/m.test(read(dir, 'release.sql').toString());
  assert.ok(retired(first));
  const copy = copyRepo();
  appendFileSync(join(copy, 'seed/06-monsters.sql'), "\nDELETE FROM Poison WHERE poisonName = 'Torpor';\n");
  const next = release(copy, first);
  assert.equal(next.version, 'v1.1.0');
  assert.ok(retired(next.out));
});

test('a change that is in no row still makes a release', () => {
  const copy = copyRepo();
  appendFileSync(join(copy, 'seed/01-reference.sql'), '\n-- a note\n');
  assert.equal(release(copy, first).version, 'v1.0.1');
});

test('a migration that a release already has may not change', () => {
  const copy = copyRepo();
  appendFileSync(join(copy, 'migrations/0003_game_data_tables.sql'), '\n-- a note\n');
  assert.throws(() => release(copy, first), /0003_game_data_tables\.sql is part of v1\.0\.0/);
});

// [what a seed must not hold, the statement, what the release says]
for (const [what, sql, message] of [
  ['BEGIN, which D1 refuses', 'BEGIN;\nCOMMIT;', /a release only changes rows, not "BEGIN;"/],
  ['a change to the tables', '/* a; b */ DROP TABLE Spell;', /a release only changes rows, not "DROP TABLE/],
  ['a statement longer than D1 takes', `UPDATE Spell SET spellRange = '${'x'.repeat(100_000)}';`, /D1 takes 100000/],
  ['a row of another source', "INSERT INTO Source (sourceAbbrev, sourceName) VALUES ('HB', 'Homebrew');", /rows of another source/],
  ['an item', "INSERT INTO Item (itemID, itemName) VALUES (1, 'Made Up');", /a table a release does not own/],
]) {
  test(`a seed with ${what} makes no release`, () => {
    const copy = copyRepo();
    appendFileSync(join(copy, 'seed/06-monsters.sql'), `\n${sql}\n`);
    const out = join(copy, 'out');
    assert.throws(() => makeRelease({ root: copy, out, commit: 'c0ffee' }), message);
    assert.ok(!existsSync(join(out, 'release.sql')));
  });
}

test('statements are told apart by the semicolons outside texts, names and comments', () => {
  const sql = "-- a; b\nINSERT INTO t VALUES ('a;''b'); /* ; */\n  DELETE FROM \"a;b\";";
  assert.deepEqual(statements(sql), ["INSERT INTO t VALUES ('a;''b');", 'DELETE FROM "a;b";']);
});

// Rows of the owner's own, each set under what the review of the first version found a load would take or overwrite.
const HB = "(SELECT sourceID FROM Source WHERE sourceAbbrev = 'HB')";
const SRD_ROW = "(SELECT sourceID FROM Source WHERE sourceAbbrev = 'SRD 5.2.1')";
const newClass = (slug, source) => `INSERT INTO Class (classSlug, className, classHitDieSides, classSkillChoices, classCasterType, sourceID)
  VALUES ('${slug}', '${slug}', 8, 2, 'none', ${source});`;
const newSubclass = (slug, classSlug) => `INSERT INTO Subclass (subclassSlug, subclassName, classID, sourceID)
  VALUES ('${slug}', '${slug}', (SELECT classID FROM Class WHERE classSlug = '${classSlug}'), ${HB});`;
const newFeature = (classSlug, subclassSlug) => `INSERT INTO ClassFeature (featureSlug, featureName, level, classID, subclassID, featureDescription, sortOrder)
  VALUES ('own-feature', 'Own', 3, (SELECT classID FROM Class WHERE classSlug = '${classSlug}'),
    (SELECT subclassID FROM Subclass WHERE subclassSlug = '${subclassSlug}'), 'x', 1);
  INSERT INTO FeatureOption (featureID, featureOptionName, featureOptionDescription)
  VALUES ((SELECT featureID FROM ClassFeature WHERE featureSlug = 'own-feature'), 'Own', 'x');`;
const own = (table, description) => `UPDATE ${table} SET sourceID = ${HB}, ${description} = 'x'
  WHERE rowid = (SELECT MIN(rowid) FROM ${table});`;
const OWN_ROWS = {
  'a feature and its option of an own class': `${newClass('own-class', HB)} ${newFeature('own-class', '-')}`,
  'a feature of an own subclass': `${newSubclass('own-subclass', 'wizard')} ${newFeature('wizard', 'own-subclass')}`,
  'an option of an own species': `INSERT INTO Species (speciesSlug, speciesName, creatureTypeID, speciesSpeedFt, sourceID)
      SELECT 'own-species', 'Own', creatureTypeID, 30, ${HB} FROM Species LIMIT 1;
    INSERT INTO SpeciesOption (speciesOptionSlug, speciesID, speciesOptionGroup, speciesOptionName)
      VALUES ('own-option', (SELECT speciesID FROM Species WHERE speciesSlug = 'own-species'), 'Own', 'Own');`,
  'the mount of own equipment, and what an own background and class start with': `
    INSERT INTO Equipment (equipmentSlug, equipmentName, equipmentKind, sourceID) VALUES ('own-beast', 'Own', 'mount', ${HB});
    INSERT INTO Mount (equipmentID) SELECT equipmentID FROM Equipment WHERE equipmentSlug = 'own-beast';
    INSERT INTO Background (backgroundSlug, backgroundName, featID, sourceID)
      SELECT 'own-background', 'Own', featID, ${HB} FROM Feat LIMIT 1;
    INSERT INTO BackgroundEquipment (backgroundID, optionLabel, goldGp)
      SELECT backgroundID, 'A', 1 FROM Background WHERE backgroundSlug = 'own-background';
    ${newClass('own-class', HB)}
    INSERT INTO ClassStartingEquipment (classID, optionLabel, goldGp)
      SELECT classID, 'A', 1 FROM Class WHERE classSlug = 'own-class';`,
  'an SRD spell linked to an own class': `${newClass('own-class', HB)}
    INSERT INTO SpellClass (spellID, classID) VALUES ((SELECT spellID FROM Spell WHERE spellSlug = 'fireball'),
      (SELECT classID FROM Class WHERE classSlug = 'own-class'));`,
  // A class of the SRD that the release does not have: what a retired one looks like to the load.
  'an own subclass of an SRD class that the release no longer has': `${newClass('gone-class', SRD_ROW)}
    ${newSubclass('own-subclass', 'gone-class')}`,
  'an own feat with the key of an SRD one': own('Feat', 'featDescription'),
  'an own condition with the key of an SRD one': own('Condition', 'conditionDescription'),
  'an own poison with the name of an SRD one': own('Poison', 'poisonDescription'),
};

// Every row of every table, as it is stored.
const everything = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((r) => JSON.stringify(Object.values(r))).sort()]);

let second; // the release.sql of the release after v1.0.0
const secondSql = () => {
  if (!second) {
    const copy = copyRepo();
    appendFileSync(join(copy, 'seed/06-monsters.sql'), "\nDELETE FROM Poison WHERE poisonName = 'Torpor';\n");
    second = read(release(copy, first).out, 'release.sql').toString('utf8');
  }
  return second;
};

for (const [what, sql] of Object.entries(OWN_ROWS)) {
  test(`a database with ${what} takes no release, and no row of it changes`, () => {
    for (const [held, next] of [
      [releaseSql, releaseSql],
      [releaseSql, secondSql()],
      [secondSql(), releaseSql],
    ]) {
      const db = emptyDb();
      load(db, held);
      db.exec("INSERT INTO Source (sourceAbbrev, sourceName) VALUES ('HB', 'Homebrew')");
      db.exec(sql);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const before = everything(db);
      assert.throws(() => load(db, next), /CHECK constraint failed: rows_of_another_source/);
      assert.deepEqual(everything(db), before);
      db.close();
    }
  });
}

test('a load that stopped half way can be run again, and a source of its own without rows is no reason to refuse', () => {
  const parts = statements(releaseSql);
  for (const stop of [1, 2, 500, 5000, parts.length - 1]) {
    const db = emptyDb();
    for (const statement of parts.slice(0, stop)) db.exec(statement);
    db.exec("INSERT INTO Source (sourceAbbrev, sourceName) VALUES ('HB', 'Homebrew')");
    load(db, releaseSql);
    const markers = db.prepare('SELECT state FROM DataRelease').all().map((r) => r.state);
    assert.deepEqual(markers, ['loaded'], `${stop}`);
    db.close();
  }
});
